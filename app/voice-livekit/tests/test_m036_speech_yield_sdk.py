"""M036 lane B: the livekit-agents 1.6.4 behaviours the sustained-speech yield
and the held short-input release rest on.

Run against the REAL SDK in CI's "Speech yield real-SDK contract" step
(``PHONE_SPEECH_YIELD_SDK_REQUIRED=1``; a skip is a failure). The bare-python
worker step stubs the SDK, so there these tests skip.

1. Held short input: a two-word final the SDK held over an interruptible line
   is committed by ``commit_user_turn`` exactly once (one end-of-turn carrying
   the held words); the next VAD end does not commit it again; an EMPTY
   commit reaches no end-of-turn but leaves ``_user_turn_committed`` latched,
   which is why the coordinator reads ``current_transcript`` first and never
   commits an empty one.
2. The hold rule the owner mirrors (``SpeechYield._sdk_holds``): the SDK holds
   a short final only while the current speech allows interruptions and is
   not interrupted.
3. The yield's interrupt: ``SpeechHandle.interrupt(force=False)`` on the exact
   real handle is synchronous; a non-interruptible real handle is refused
   before any call; the SDK stores a cut line with ``started_speaking_at`` /
   ``stopped_speaking_at`` metrics, the keys the S01 audible bound reads.

No candidate data: synthetic text only.
"""

from __future__ import annotations

import asyncio
import inspect
import os
import types
import unittest
from unittest import mock

_REQUIRED = os.environ.get("PHONE_SPEECH_YIELD_SDK_REQUIRED") == "1"


def _real_sdk():
    try:
        import livekit.agents as agents  # noqa: PLC0415
        from livekit.agents import stt, vad  # noqa: PLC0415
        from livekit.agents.llm import ChatContext  # noqa: PLC0415
        from livekit.agents.voice import (  # noqa: PLC0415
            agent_activity, audio_recognition, speech_handle,
        )
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(getattr(agents, "__version__", None), str):
        return None  # the bare-python test stub
    return {
        "agents": agents, "stt": stt, "vad": vad, "ChatContext": ChatContext,
        "agent_activity": agent_activity, "audio_recognition": audio_recognition,
        "speech_handle": speech_handle,
    }


_SDK = _real_sdk()


def setUpModule():  # noqa: N802
    if _SDK is None:
        if _REQUIRED:
            raise RuntimeError(
                "PHONE_SPEECH_YIELD_SDK_REQUIRED=1 but the real livekit-agents SDK is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


class TestPinnedVersion(unittest.TestCase):
    def test_the_pinned_sdk_is_what_these_contracts_were_measured_on(self):
        self.assertEqual(_SDK["agents"].__version__, "1.6.4")


class _Recognition(unittest.IsolatedAsyncioTestCase):
    """A real ``AudioRecognition`` in VAD-based turn detection (production's
    mode with a turn-detector object), its hooks a mock that applies the
    SDK's own short-final hold while the bot is "speaking"."""

    async def asyncSetUp(self) -> None:
        from opentelemetry import trace  # noqa: PLC0415

        self.bot_speaking = True
        self.ended: list[str] = []

        def on_end_of_turn(info):
            words = len(info.new_transcript.split())
            if self.bot_speaking and words < 3:
                return False  # AgentActivity.on_end_of_turn's hold
            self.ended.append(info.new_transcript)
            return True

        hooks = mock.Mock()
        hooks.on_end_of_turn.side_effect = on_end_of_turn
        hooks.retrieve_chat_ctx.return_value = _SDK["ChatContext"]()
        session = types.SimpleNamespace(options=types.SimpleNamespace(interruption={}), amd=None)
        endpointing = types.SimpleNamespace(min_delay=0.0, max_delay=0.0)
        rec = _SDK["audio_recognition"].AudioRecognition(
            session, hooks=hooks, endpointing=endpointing, stt=mock.Mock(), vad=mock.Mock(),
            using_default_vad=False, interruption_detection=None, turn_detection=None,
        )
        rec._ensure_user_turn_span = lambda: trace.INVALID_SPAN  # noqa: SLF001
        rec._check_user_turn_limit = mock.Mock()  # noqa: SLF001
        self.rec = rec
        self.hooks = hooks

    async def final(self, text):
        stt = _SDK["stt"]
        await self.rec._on_stt_event(stt.SpeechEvent(  # noqa: SLF001
            type=stt.SpeechEventType.FINAL_TRANSCRIPT,
            alternatives=[stt.SpeechData(language="en", text=text)],
        ))
        await self.settle()

    async def vad_end(self):
        await self.rec._on_vad_event(types.SimpleNamespace(  # noqa: SLF001
            type=_SDK["vad"].VADEventType.END_OF_SPEECH, silence_duration=0.3,
            inference_duration=0.0,
        ))
        await self.settle()

    async def settle(self):
        task = getattr(self.rec, "_end_of_turn_task", None)
        if task is not None:
            await asyncio.wait_for(asyncio.gather(task, return_exceptions=True), timeout=5)
        for _ in range(5):
            await asyncio.sleep(0)

    async def commit(self):
        future = self.rec.commit_user_turn(
            audio_detached=False, transcript_timeout=0.1, stt_flush_duration=0.0)
        result = await asyncio.wait_for(future, timeout=5)
        await self.settle()
        return result


class TestHeldShortInputRelease(_Recognition):
    async def test_a_held_short_final_commits_once_through_commit_user_turn(self):
        # d7b4b9f8: "Yes, certainly." finalized while the question played.
        await self.final("Yes, certainly.")
        self.assertEqual(self.ended, [])                          # held
        self.assertEqual(self.rec.current_transcript, "Yes, certainly.")
        await self.vad_end()                                     # still speaking: still held
        self.assertEqual(self.ended, [])
        self.bot_speaking = False                                # the line finished
        self.assertEqual(await self.commit(), "Yes, certainly.")
        self.assertEqual(self.ended, ["Yes, certainly."])         # exactly one turn
        self.assertEqual(self.rec.current_transcript, "")
        self.assertFalse(self.rec._user_turn_committed)          # noqa: SLF001
        await self.vad_end()                                     # the next VAD end
        self.assertEqual(self.ended, ["Yes, certainly."])         # no second commit

    async def test_an_empty_commit_ends_no_turn_but_latches_the_turn_flag(self):
        # Why _m036_commit_held_turn reads current_transcript before committing.
        self.bot_speaking = False
        self.assertEqual(self.rec.current_transcript, "")
        self.assertEqual(await self.commit(), "")
        self.assertEqual(self.ended, [])
        self.assertTrue(self.rec._user_turn_committed)           # noqa: SLF001

    def test_the_coordinator_guard_reads_this_transcript_property(self):
        import agent as agent_mod  # noqa: PLC0415

        source = inspect.getsource(agent_mod._run_native_phone_screening)
        self.assertIn('getattr(session, "_activity", None), "_audio_recognition", None', source)
        self.assertIn('getattr(recognition, "current_transcript", None)', source)
        prop = _SDK["audio_recognition"].AudioRecognition.current_transcript
        self.assertIsInstance(prop, property)
        activity = inspect.getsource(_SDK["agent_activity"].AgentActivity.commit_user_turn)
        self.assertIn("self._audio_recognition.commit_user_turn(", activity)


class TestTheHoldRuleTheOwnerMirrors(unittest.TestCase):
    def test_on_end_of_turn_holds_only_over_an_interruptible_uninterrupted_line(self):
        source = inspect.getsource(_SDK["agent_activity"].AgentActivity.on_end_of_turn)
        for condition in ("self._current_speech is not None",
                          "self._current_speech.allow_interruptions",
                          "not self._current_speech.interrupted",
                          'self._session.options.interruption["min_words"]'):
            self.assertIn(condition, source)
        import phone_speech_yield as sy  # noqa: PLC0415
        mirror = inspect.getsource(sy.SpeechYield._sdk_holds)
        self.assertIn('"allow_interruptions"', mirror)
        self.assertIn('"interrupted"', mirror)

    def test_nothing_reruns_end_of_turn_when_the_agent_stops_speaking(self):
        # The defect-3 mechanism: the held words wait for the next utterance.
        recognition = inspect.getsource(
            _SDK["audio_recognition"].AudioRecognition.on_end_of_agent_speech)
        self.assertNotIn("_run_eou_detection", recognition)


class TestTheYieldOnARealHandle(unittest.IsolatedAsyncioTestCase):
    def _owner(self, handle):
        import phone_speech_yield as sy  # noqa: PLC0415

        yielded = []
        owner = sy.SpeechYield(
            clock=lambda: 10.0, log=mock.Mock(), current_speech=lambda: handle,
            bot_speaking=lambda: True, blocked=lambda: None, flags_on=lambda: True,
            exchange=lambda: 1, candidate_speaking=lambda: True,
            on_yield=lambda h, record: yielded.append(h), threshold=1.2,
        )
        owner.on_speech_created(types.SimpleNamespace(speech_handle=handle, source="generate_reply"))
        return owner, yielded

    @staticmethod
    def _talk(owner, seconds):
        owner.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), 10.0)
        duration = 0.05
        while duration < seconds:
            duration += 0.032
            owner.on_vad("inference_done", types.SimpleNamespace(
                speaking=True, speech_duration=duration, probability=0.9), 10.0 + duration)

    async def test_the_exact_interruptible_handle_stops_at_once_and_nothing_else(self):
        SpeechHandle = _SDK["speech_handle"].SpeechHandle
        handle = SpeechHandle.create(allow_interruptions=True)
        other = SpeechHandle.create(allow_interruptions=True)
        owner, yielded = self._owner(handle)
        self._talk(owner, 1.0)
        self.assertFalse(handle.interrupted)                     # under the threshold
        self._talk(owner, 1.5)
        self.assertTrue(handle.interrupted)                      # synchronous
        self.assertFalse(handle.done())                          # its tasks still finish
        self.assertFalse(other.interrupted)                      # exact handle only
        self.assertEqual(yielded, [handle])
        handle._mark_done()                                      # noqa: SLF001
        await asyncio.wait_for(handle.wait_for_playout(), timeout=1.0)
        await asyncio.gather(*owner.retire(), return_exceptions=True)

    async def test_a_non_interruptible_real_handle_is_never_touched(self):
        SpeechHandle = _SDK["speech_handle"].SpeechHandle
        handle = SpeechHandle.create(allow_interruptions=False)
        owner, yielded = self._owner(handle)
        self._talk(owner, 3.0)
        self.assertFalse(handle.interrupted)
        self.assertEqual(yielded, [])
        self.assertIn("refused_non_interruptible", owner.counters)

    def test_a_cut_line_is_stored_with_the_audible_duration_keys(self):
        # The S01 bound (agent._m036_cut_played_sec) reads exactly these keys
        # from the interrupted assistant item; every reply path writes both.
        activity = inspect.getsource(_SDK["agent_activity"].AgentActivity)
        self.assertEqual(activity.count('assistant_metrics["started_speaking_at"] = '), 3)
        self.assertEqual(activity.count('assistant_metrics["stopped_speaking_at"] = '), 3)
        self.assertIn("interrupted=speech_handle.interrupted", activity)
        import agent as agent_mod  # noqa: PLC0415

        item = types.SimpleNamespace(metrics={"started_speaking_at": 100.0,
                                              "stopped_speaking_at": 101.72})
        self.assertAlmostEqual(agent_mod._m036_cut_played_sec(item, True), 1.72)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
