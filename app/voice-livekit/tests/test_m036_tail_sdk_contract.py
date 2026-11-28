"""M036 S14: the livekit-agents 1.6.4 behaviours streamed-tail recovery relies on.

Run against the REAL SDK in CI's "Tail recovery real-SDK contract" step (the
shared SDK venv, ``M036_TAIL_SDK_CONTRACT_REQUIRED=1``, a skip is a failure).
The bare-python worker discovery stubs the SDK, so there these tests skip.

What `on_streamed_tail_truncated` / `_m036_tail_recover` (agent.py) assume:

1. a reply speech task whose ``llm_node`` returns early (the truncated tail)
   still marks its handle done, so the recovery's
   ``handle.wait_for_playout()`` on the PREFIX handle resolves;
2. ``SpeechHandle.interrupted`` is False after a natural end and True after a
   barge-in (``interrupt()``), and stays readable once the handle is done;
3. the recovery task is created INSIDE ``llm_node``, so it inherits the SDK's
   ``_SpeechHandleContextVar`` (the prefix handle). That is harmless: the task
   is not linked into the prefix handle's tasks (no circular wait), and
   ``say()`` / ``wait_for_playout()`` never read the variable; ``say()`` makes
   exactly one new handle.

No candidate data: synthetic text only, no audio, no provider.
"""

from __future__ import annotations

import asyncio
import inspect
import os
import unittest

_REQUIRED = os.environ.get("M036_TAIL_SDK_CONTRACT_REQUIRED") == "1"


def _real_sdk():
    """The real livekit-agents modules, or None (bare python / the test stub)."""
    try:
        import livekit.agents as agents  # noqa: PLC0415
        from livekit.agents.voice import agent_activity, agent_session, speech_handle  # noqa: PLC0415
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(getattr(agents, "__version__", None), str):
        return None  # the test stub
    return {
        "agents": agents, "agent_activity": agent_activity,
        "agent_session": agent_session, "speech_handle": speech_handle,
    }


_SDK = _real_sdk()


def setUpModule():  # noqa: N802
    if _SDK is None:
        if _REQUIRED:
            raise RuntimeError(
                "M036_TAIL_SDK_CONTRACT_REQUIRED=1 but the real livekit-agents SDK is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


class _ContractCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        agents = _SDK["agents"]
        self.agent = agents.Agent(instructions="contract test")
        # No VAD and manual turns: nothing native is started (no audio here).
        self.session = agents.AgentSession(vad=None, turn_detection="manual")
        await self.session.start(self.agent)
        self.activity = self.session._activity  # noqa: SLF001
        self.SpeechHandle = _SDK["speech_handle"].SpeechHandle
        self.ctxvar = _SDK["agent_activity"]._SpeechHandleContextVar  # noqa: SLF001

    async def asyncTearDown(self) -> None:
        await self.session.aclose()


class TestPinnedVersion(unittest.TestCase):
    def test_the_pinned_sdk_is_what_these_contracts_were_measured_on(self):
        self.assertEqual(_SDK["agents"].__version__, "1.6.4")


class TestEarlyReturnAndTheTailTask(_ContractCase):
    async def test_an_early_returning_reply_resolves_playout_and_the_tail_says_once(self):
        prefix = self.SpeechHandle.create(allow_interruptions=True)
        spawned: dict = {}
        created: list = []

        def on_created(event):
            created.append(event.speech_handle)
        self.session.on("speech_created", on_created)

        async def reply_task() -> None:
            # The reply's llm_node released a prefix, a veto truncated the
            # tail, and the node spawned the recovery and returned early.
            async def tail():
                inherited = self.ctxvar.get(None)
                await prefix.wait_for_playout()
                handle = self.session.say("What is your notice period?",
                                          allow_interruptions=True)
                return inherited, handle
            spawned["task"] = asyncio.create_task(tail())

        self.activity._create_speech_task(  # noqa: SLF001
            reply_task(), speech_handle=prefix, name="prefix_reply",
        )
        await asyncio.sleep(0)
        while "task" not in spawned:
            await asyncio.sleep(0.01)
        # (3) not linked into the prefix: no circular wait on its own playout.
        self.assertNotIn(spawned["task"], prefix._tasks)  # noqa: SLF001
        inherited, handle = await asyncio.wait_for(spawned["task"], timeout=5)
        # (1) the early return marked the prefix done; (2) a natural end.
        self.assertTrue(prefix.done())
        self.assertIs(prefix.interrupted, False)
        # (3) the variable WAS inherited (documented), yet say() made exactly
        # one new, distinct handle.
        self.assertIs(inherited, prefix)
        self.assertIsNot(handle, prefix)
        self.assertEqual(created, [handle])


class TestInterruptedFlag(_ContractCase):
    async def test_barge_in_is_true_and_a_natural_end_is_false(self):
        release = asyncio.Event()

        async def body() -> None:
            await release.wait()

        barged = self.SpeechHandle.create(allow_interruptions=True)
        natural = self.SpeechHandle.create(allow_interruptions=True)
        self.activity._create_speech_task(body(), speech_handle=barged, name="barged")  # noqa: SLF001
        self.activity._create_speech_task(body(), speech_handle=natural, name="natural")  # noqa: SLF001
        barged.interrupt()
        self.assertIs(barged.interrupted, True)
        release.set()
        await asyncio.wait_for(barged.wait_for_playout(), timeout=5)
        await asyncio.wait_for(natural.wait_for_playout(), timeout=5)
        self.assertIs(barged.interrupted, True)
        self.assertIs(natural.interrupted, False)


class TestTheContextVariableIsNotConsulted(unittest.TestCase):
    def test_say_and_wait_for_playout_never_read_it(self):
        activity = _SDK["agent_activity"].AgentActivity
        session = _SDK["agent_session"].AgentSession
        handle = _SDK["speech_handle"].SpeechHandle
        for fn in (activity.say, session.say, handle.wait_for_playout):
            with self.subTest(fn.__qualname__):
                self.assertNotIn("_SpeechHandleContextVar", inspect.getsource(fn))
        # The wait_for_playout guard fires only inside a function tool.
        self.assertIn("info.function_call", inspect.getsource(handle.wait_for_playout))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
