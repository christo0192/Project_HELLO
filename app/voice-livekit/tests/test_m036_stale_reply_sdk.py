"""M036 S04: the livekit-agents 1.6.4 behaviours stale-reply cancellation rests on.

Run against the REAL SDK in CI's "Stale-reply cancellation real-SDK contract"
step (``PHONE_STALE_REPLY_SDK_REQUIRED=1``; a skip is a failure). The
bare-python worker step stubs the SDK, so there these tests skip.

1. ``SpeechHandle.interrupt(force=False)`` is synchronous, returns the same
   handle, sets ``interrupted`` at once and leaves ``done()`` False until the
   speech tasks finish; a non-interruptible handle raises instead. The 5 s
   interruption failsafe exists. The canceller acts on exactly that.
2. ``SpeechCreatedEvent.source`` tells a generated reply from a ``say()`` line.
3. Why the SDK alone lets the stale reply out: ``on_final_transcript`` emits
   ``user_input_transcribed`` (S04's hook) BEFORE ``_interrupt_by_audio_activity``,
   and AudioRecognition calls that hook BEFORE appending the final to
   ``current_transcript``, so the word floor cannot see the new final; the
   current speech is only interrupted when the turn commits.
4. The phone ``tts_node`` seam on the real ``Agent`` base: a vetoed first frame
   releases nothing, including a cancellation in the first frame's own tick.

No candidate data: synthetic text only.
"""

from __future__ import annotations

import asyncio
import inspect
import os
import types
import unittest
from unittest.mock import MagicMock, patch

_REQUIRED = os.environ.get("PHONE_STALE_REPLY_SDK_REQUIRED") == "1"


def _real_sdk():
    try:
        import livekit.agents as agents  # noqa: PLC0415
        from livekit.agents.voice import (  # noqa: PLC0415
            agent_activity, audio_recognition, events, speech_handle,
        )
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(getattr(agents, "__version__", None), str):
        return None  # the bare-python test stub
    return {
        "agents": agents, "agent_activity": agent_activity,
        "audio_recognition": audio_recognition, "events": events,
        "speech_handle": speech_handle,
    }


_SDK = _real_sdk()


def setUpModule():  # noqa: N802
    if _SDK is None:
        if _REQUIRED:
            raise RuntimeError(
                "PHONE_STALE_REPLY_SDK_REQUIRED=1 but the real livekit-agents SDK is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


def _canceller(handle, recovery, **overrides):
    import phone_stale_cancel as sc  # noqa: PLC0415
    state = {"generation": 1, "output": False}
    canceller = sc.StaleReplyCanceller(
        clock=lambda: 10.0, log=MagicMock(), recovery=recovery,
        current_generation=lambda: state["generation"], current_handle=lambda: handle,
        output_started=lambda: state["output"], blocked=lambda: None,
        previous_answer=lambda: "", flags_on=lambda: True, **overrides,
    )
    canceller.on_armed(1, rearm=False, exchange=1, revision=1)
    canceller.on_speech_created(types.SimpleNamespace(speech_handle=handle, source="generate_reply"))
    canceller.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), 10.0)
    canceller.on_vad("end_of_speech", types.SimpleNamespace(speech_duration=1.0), 10.0)
    return canceller


class TestSpeechHandleContract(unittest.IsolatedAsyncioTestCase):
    def _recovery(self):
        import phone_recovery  # noqa: PLC0415
        return phone_recovery.RecoveryController(enabled=True, clock=lambda: 10.0, log=MagicMock())

    async def test_interrupt_force_false_is_synchronous_and_exact(self):
        SpeechHandle = _SDK["speech_handle"].SpeechHandle
        handle = SpeechHandle.create(allow_interruptions=True)
        other = SpeechHandle.create(allow_interruptions=True)
        recovery = self._recovery()
        canceller = _canceller(handle, recovery)
        self.assertFalse(handle.interrupted)
        canceller.on_transcript("and I also led the regional rollout", is_final=True)
        self.assertTrue(handle.interrupted)          # set synchronously
        self.assertFalse(handle.done())             # tasks still finishing
        self.assertFalse(other.interrupted)         # exact handle only
        self.assertEqual(recovery.cancels, {1: 1})
        self.assertTrue(canceller.frame_vetoed(1))  # late frames owed silence
        handle._mark_done()                         # the SDK's completion
        await asyncio.wait_for(handle.wait_for_playout(), timeout=1.0)
        self.assertFalse(canceller.frame_vetoed(1))
        self.assertIs(handle.interrupt(force=False), handle)
        await asyncio.gather(*canceller.retire(), return_exceptions=True)

    async def test_non_interruptible_handle_raises_and_is_never_touched(self):
        SpeechHandle = _SDK["speech_handle"].SpeechHandle
        handle = SpeechHandle.create(allow_interruptions=False)
        with self.assertRaises(RuntimeError):
            handle.interrupt(force=False)
        self.assertFalse(handle.interrupted)
        recovery = self._recovery()
        canceller = _canceller(handle, recovery)
        canceller.on_transcript("and I also led the regional rollout", is_final=True)
        self.assertFalse(handle.interrupted)
        self.assertEqual(recovery.cancels, {})
        self.assertEqual(canceller.counters["abandoned_non_interruptible"], 1)

    async def test_interruption_failsafe_marks_done(self):
        module = _SDK["speech_handle"]
        self.assertEqual(module.INTERRUPTION_TIMEOUT, 5.0)
        source = inspect.getsource(module.SpeechHandle._cancel)
        self.assertIn("INTERRUPTION_TIMEOUT", source)
        self.assertIn("self._mark_done()", source)

    async def test_speech_context_var_names_the_exact_stream_handle(self):
        # The coordinator's stream_speech reads agent_activity's
        # _SpeechHandleContextVar: the SDK sets it on every speech task
        # (generate_reply and say alike) and a TTS task created inside
        # inherits it, so the veto silences only the cancelled handle's frames.
        import contextvars  # noqa: PLC0415
        activity = _SDK["agent_activity"]
        var = activity._SpeechHandleContextVar
        self.assertIsInstance(var, contextvars.ContextVar)
        create = inspect.getsource(activity.AgentActivity._create_speech_task)
        self.assertIn("_SpeechHandleContextVar.set(speech_handle)", create)
        self.assertIn("asyncio.create_task(", create)
        SpeechHandle = _SDK["speech_handle"].SpeechHandle
        reply = SpeechHandle.create(allow_interruptions=True)
        say_line = SpeechHandle.create(allow_interruptions=True)
        recovery = self._recovery()
        canceller = _canceller(reply, recovery, stream_speech=lambda: var.get(None))
        canceller.on_transcript("and I also led the regional rollout", is_final=True)
        self.assertTrue(reply.interrupted)

        async def tts_task():
            await asyncio.sleep(0)
            return canceller.frame_vetoed(1)

        async def speech_task(handle):
            token = var.set(handle)
            try:
                inner = asyncio.create_task(tts_task())  # perform_tts_inference shape
            finally:
                var.reset(token)
            return await inner

        self.assertTrue(await speech_task(reply))
        self.assertFalse(await speech_task(say_line))
        self.assertIsNone(var.get(None))
        await asyncio.gather(*canceller.retire(), return_exceptions=True)

    def test_speech_created_source_distinguishes_say_from_generated(self):
        event = _SDK["events"].SpeechCreatedEvent
        annotation = event.model_fields["source"].annotation
        self.assertEqual(set(getattr(annotation, "__args__", ())), {"say", "generate_reply"})
        self.assertIn("speech_handle", event.model_fields)


class TestWhyTheSdkLetsTheStaleReplyOut(unittest.TestCase):
    def test_transcript_hook_runs_before_the_sdk_word_floor(self):
        activity = inspect.getsource(_SDK["agent_activity"].AgentActivity.on_final_transcript)
        self.assertLess(activity.index("self._session._user_input_transcribed("),
                        activity.index("self._interrupt_by_audio_activity()"))
        recognition = inspect.getsource(_SDK["audio_recognition"].AudioRecognition._on_stt_event)
        final = recognition.index("stt.SpeechEventType.FINAL_TRANSCRIPT")
        hook = recognition.index("self._hooks.on_final_transcript(", final)
        append = recognition.index('self._audio_transcript += f" {transcript}"', final)
        self.assertLess(hook, append)
        floor = inspect.getsource(_SDK["agent_activity"].AgentActivity._interrupt_by_audio_activity)
        self.assertIn("self._audio_recognition.current_transcript", floor)

    def test_commit_interrupts_the_current_speech_before_the_hook(self):
        task = inspect.getsource(_SDK["agent_activity"].AgentActivity._user_turn_completed_task)
        self.assertLess(task.index("await current_speech.interrupt()"),
                        task.index("await self._agent.on_user_turn_completed("))
        commit = inspect.getsource(_SDK["agent_activity"].AgentActivity.on_end_of_turn)
        self.assertIn("not self._current_speech.interrupted", commit)


class TestPhoneTtsSeamOnTheRealAgent(unittest.IsolatedAsyncioTestCase):
    async def _frames(self, veto, *, cancel_in_first_frame=False, min_chars="0"):
        import phone  # noqa: PLC0415
        agents = _SDK["agents"]

        async def fake_tts(self, text, model_settings):  # noqa: ARG001
            async for _ in text:
                pass
            for index in range(3):
                yield ("frame", index)

        agent = phone.phone_agent_class(agents.Agent)(
            "contract", client=MagicMock(), attempt_id="a", say=MagicMock(), native_turns=True,
        )
        agent.arm_reply_generation(1)
        state = {"vetoed": False}

        def first_frame(generation, mono, wall):  # noqa: ARG001
            if cancel_in_first_frame:
                state["vetoed"] = True  # a cancellation landing in this very tick

        agent._on_tts_first_frame = first_frame
        if veto is not None:
            agent._m036_frame_veto = lambda generation: veto or state["vetoed"]

        async def text():
            yield "Got it, thanks. "
            yield "What is your notice period?"

        with patch.object(agents.Agent, "tts_node", fake_tts), \
                patch.dict(os.environ, {"PHONE_TTS_FLUSH_MIN_CHARS": min_chars}):
            return [frame async for frame in agent.tts_node(text(), None)]

    async def test_vetoed_first_frame_releases_nothing(self):
        for min_chars in ("0", "12"):
            with self.subTest(min_chars=min_chars):
                baseline = await self._frames(None, min_chars=min_chars)
                self.assertGreaterEqual(len(baseline), 3)
                self.assertEqual(await self._frames(True, min_chars=min_chars), [])
                self.assertEqual(await self._frames(False, min_chars=min_chars), baseline)

    async def test_cancellation_in_the_first_frames_own_tick_releases_nothing(self):
        self.assertEqual(await self._frames(False, cancel_in_first_frame=True), [])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
