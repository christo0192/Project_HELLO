"""M036 S17 rig on the REAL livekit-agents 1.6.4 session, with fake vendors only.

AgentSession, its audio/turn pipeline, the local EOU, the phone Agent class,
run_phone_gate and the native coordinator are production code; only Sarvam
STT/TTS, the interviewer LLM and the bot-audio re-transcription are fakes, so
this is deterministic, offline and costs nothing. Skipped in bare-Python
discovery; M036_LIVE_RIG_SDK_REQUIRED=1 (the CI real-SDK step) turns the
skip into a failure.
"""
from __future__ import annotations

import asyncio
from collections import deque
import contextlib
import math
import os
from pathlib import Path
import shutil
import tempfile
import time
import types
import unittest
from unittest.mock import patch

try:
    from livekit.agents import llm as agents_llm, stt as agents_stt, tts as agents_tts
    from livekit.agents import utils as agents_utils
except ImportError:  # bare CI: no SDK
    agents_llm = None

REQUIRED = os.getenv("M036_LIVE_RIG_SDK_REQUIRED") == "1"
TONE_RATE = 22050


def tone(seconds, rate, freq=320., amplitude=6000):
    from tools.m036_live_audio import pcm_bytes
    return pcm_bytes(amplitude * math.sin(2 * math.pi * freq * i / rate) for i in range(int(seconds * rate)))


class Fakes:
    """Vendor fakes. STT 'hears' the oracle text of the caller line playing."""
    energy_vad = True
    eou_fallback = True  # deterministic endpointing on tone audio

    def __init__(self, *, seconds_per_char=.012):
        self.heard = deque()
        self.spoken = []
        self.agent = None
        self.clock = lambda: 0.
        self.seconds_per_char = seconds_per_char
        self.stt_kwargs, self.tts_kwargs = [], []

    def hear(self, text):
        if text:
            self.heard.append(text)

    async def synthesize(self, text, pace):
        self.synth_calls = getattr(self, "synth_calls", 0) + 1
        words = max(1, len(text.split()))
        return tone(min(6., .28 * words / pace), TONE_RATE, freq=180.), TONE_RATE

    async def recognize(self, pcm, segment):
        # Ground truth for the fake: every TTS stream opened for this playout
        # (the phone tts_node may split one line across streams).
        begin, self.last_end = getattr(self, "last_end", -1.), segment["end"]
        return " ".join(text for at, text in self.spoken if begin < at <= segment["end"] and text).strip()

    def stt(self, **kwargs):
        self.stt_kwargs.append(kwargs)
        return _FakeSTT(self)

    def tts(self, **kwargs):
        self.tts_kwargs.append({k: v for k, v in kwargs.items() if k != "api_key"})
        return _FakeTTS(self)

    def llm(self):
        return _FakeLLM(self)

    def reply(self):
        snapshot = getattr(self.agent, "_endpointing_reply_snapshot", None) or {}
        return (snapshot.get("fallback_without_prefix") or snapshot.get("fallback")
                or getattr(self.agent, "_generation_objective", None) or "Understood.")


if agents_llm is not None:
    class _FakeRecognize(agents_stt.RecognizeStream):
        async def _run(self):
            fakes = self._stt.fakes
            voiced = quiet = 0.
            speaking = interim_sent = False
            async for frame in self._input_ch:
                if isinstance(frame, self._FlushSentinel):
                    continue
                from tools.m036_live_audio import samples
                data = samples(bytes(frame.data))
                rms = math.sqrt(sum(x * x for x in data) / max(1, len(data)))
                if rms > 500:
                    voiced, quiet = voiced + frame.duration, 0.
                else:
                    quiet += frame.duration
                if not speaking and voiced >= .06:
                    speaking, interim_sent = True, False
                    self._event_ch.send_nowait(agents_stt.SpeechEvent(type=agents_stt.SpeechEventType.START_OF_SPEECH))
                if speaking and not interim_sent and voiced >= .3 and fakes.heard:
                    interim_sent = True
                    self._event_ch.send_nowait(agents_stt.SpeechEvent(
                        type=agents_stt.SpeechEventType.INTERIM_TRANSCRIPT,
                        alternatives=[agents_stt.SpeechData(language="en-IN", text=fakes.heard[0])]))
                if speaking and quiet >= .35:
                    speaking, voiced = False, 0.
                    text = fakes.heard.popleft() if fakes.heard else ""
                    if text:
                        self._event_ch.send_nowait(agents_stt.SpeechEvent(
                            type=agents_stt.SpeechEventType.FINAL_TRANSCRIPT,
                            alternatives=[agents_stt.SpeechData(language="en-IN", text=text, confidence=1.)]))
                    self._event_ch.send_nowait(agents_stt.SpeechEvent(type=agents_stt.SpeechEventType.END_OF_SPEECH))

    class _FakeSTT(agents_stt.STT):
        def __init__(self, fakes):
            super().__init__(capabilities=agents_stt.STTCapabilities(streaming=True, interim_results=True))
            self.fakes = fakes

        async def _recognize_impl(self, buffer, *, language=None, conn_options=None):
            raise NotImplementedError

        def stream(self, *, language=None, conn_options=None):
            from livekit.agents import DEFAULT_API_CONNECT_OPTIONS
            return _FakeRecognize(stt=self, conn_options=conn_options or DEFAULT_API_CONNECT_OPTIONS)

    class _FakeSynth(agents_tts.SynthesizeStream):
        async def _run(self, output_emitter):
            fakes = self._tts.fakes
            output_emitter.initialize(request_id="fake", sample_rate=TONE_RATE, num_channels=1,
                                      mime_type="audio/pcm", stream=True)
            text, segment = "", 0

            async def emit(value, number):
                output_emitter.start_segment(segment_id=f"s{number}")
                fakes.spoken.append((fakes.clock(), value.strip()))
                pcm = tone(max(.3, fakes.seconds_per_char * len(value)), TONE_RATE)
                step = int(TONE_RATE * .02) * 2
                for offset in range(0, len(pcm), step):
                    output_emitter.push(pcm[offset:offset + step])
                await asyncio.sleep(0)
                output_emitter.end_segment()
            async for item in self._input_ch:
                if isinstance(item, self._FlushSentinel):
                    if text.strip():
                        await emit(text, segment)
                        segment += 1
                    text = ""
                else:
                    text += item
            if text.strip():
                await emit(text, segment)

    class _FakeTTS(agents_tts.TTS):
        def __init__(self, fakes):
            super().__init__(capabilities=agents_tts.TTSCapabilities(streaming=True),
                             sample_rate=TONE_RATE, num_channels=1)
            self.fakes = fakes

        def synthesize(self, text, *, conn_options=None):
            raise NotImplementedError

        def stream(self, *, conn_options=None):
            from livekit.agents import DEFAULT_API_CONNECT_OPTIONS
            return _FakeSynth(tts=self, conn_options=conn_options or DEFAULT_API_CONNECT_OPTIONS)

    class _FakeLLMStream:
        def __init__(self, text):
            self.text = text

        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        def __aiter__(self):
            return self._chunks()

        async def aclose(self):
            pass

        async def _chunks(self):
            for index, word in enumerate(self.text.split(" ")):
                await asyncio.sleep(.005)
                yield agents_llm.ChatChunk(id="chunk", delta=agents_llm.ChoiceDelta(
                    role="assistant", content=(" " if index else "") + word))

    class _FakeLLM(agents_llm.LLM):
        def __init__(self, fakes):
            super().__init__()
            self.fakes = fakes

        def chat(self, *, chat_ctx, tools=None, **kwargs):
            return _FakeLLMStream(self.fakes.reply())


ENV = {"SARVAM_API_KEY": "test-only-not-a-key", "PHONE_LLM_API_KEY": "test-only-not-a-key",
       "PHONE_PRIMARY_MODEL": "deepseek-v4-flash", "PHONE_LLM_SDK": "openai",
       "PHONE_LLM_BASE_URL": "https://api.deepseek.com/v1", "PHONE_LLM_REASONING_EFFORT": "none"}


@unittest.skipUnless(agents_llm is not None or REQUIRED, "livekit-agents is not installed (bare CI)")
class LiveRigOnRealSession(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from tools import m036_live_providers as providers
        self.providers = providers
        self.root = Path(tempfile.mkdtemp(prefix="s17-sdk-"))
        self.addCleanup(shutil.rmtree, self.root, True)

    async def run_scenario(self, scenario, arm="today", overrides=None, seconds_per_char=.012, eou_bound="min"):
        from tools import m036_live_evidence as evidence
        from tools.m036_phone_simulator import network_forbidden
        profile, _ = self.providers.arm_environment(ENV, arm, self.providers.production_profile(), overrides)
        fakes = Fakes(seconds_per_char=seconds_per_char)
        with patch.dict(os.environ, profile, clear=False), network_forbidden():
            async with agents_utils.http_context.open() if hasattr(agents_utils, "http_context") else _null():
                provider = self.providers.RealProviders(ENV, arm, self.root, environment=profile, fakes=fakes,
                                                        eou_bound=eou_bound)
                self.last_provider = provider
                provider.initialize()
                folder = self.root / (scenario.name if eou_bound == "min" else f"{scenario.name}-{eou_bound}")
                folder.mkdir()
                try:
                    raw = await asyncio.wait_for(provider.run(scenario, folder, max_seconds=150), 160)
                finally:
                    await provider.aclose()
        metrics, turns = evidence.measure(raw["events"], ended_at=raw["ended_at"], checks=raw["checks"])
        return raw, metrics, turns, fakes, folder

    async def test_clean_call_runs_end_to_end_with_measured_timeline(self):
        from tools import m036_live_scenarios as scenarios
        scenario = scenarios.load("clean")[0]
        raw, metrics, turns, fakes, folder = await self.run_scenario(scenario)
        self.assertEqual(raw["errors"], [], [r for r in raw["ownership_trace"] if r["kind"] == "exception"])
        self.assertEqual(raw["api_violations"], [])
        self.assertTrue(raw["checks"]["gate_allowed"])
        self.assertEqual([b["question_key"] for b in raw["boundaries"]], ["role", "notice"])
        self.assertTrue((folder / "audio.wav").exists())
        self.assertGreaterEqual(len(metrics["latency"]["samples"]), 2)
        self.assertTrue(metrics["timing_complete"])
        self.assertEqual(metrics["bot_lines_cut"], 0)
        self.assertEqual(metrics["dead_air_7"], 0)
        self.assertEqual(raw["checks"]["lost_answers"], 0)
        self.assertEqual(raw["checks"]["wrong_question"], 0)
        self.assertEqual(raw["checks"]["repeated_questions"], 0)
        self.assertTrue(raw["checks"]["legal_exact"])
        self.assertTrue(raw["checks"]["goodbye"])
        # Today arm: production models and the phone negative-VAD tuning reach the constructors.
        self.assertEqual(fakes.stt_kwargs[0]["model"], "saaras:v3")
        self.assertEqual(fakes.stt_kwargs[0]["negative_speech_threshold"], .55)
        self.assertEqual(fakes.tts_kwargs[0]["model"], "bulbul:v3")
        self.assertEqual(fakes.tts_kwargs[0]["speaker"], "simran")
        # Every timed turn carries the full per-turn timeline.
        answered = [t for t in turns if t.get("latency") is not None and t["turn"] != "consent"]
        for row in answered:
            for key in ("caller_end", "stt_final", "llm_first_token", "tts_first_frame",
                        "bot_audio_start", "bot_audio_end"):
                self.assertIsNotNone(row.get(key), (key, row))

    async def test_eou_bracket_max_waits_the_max_delay_through_the_sdk_path(self):
        from tools import m036_live_scenarios as scenarios
        scenario = scenarios.load("clean")[0]
        _, low, _, _, _ = await self.run_scenario(scenario)
        raw, high, _, _, _ = await self.run_scenario(scenario, eou_bound="max")
        self.assertEqual(raw["errors"], [], raw["errors"])
        self.assertEqual(raw["effective_configuration"]["eou"], "bracket-max (every turn scored incomplete)")
        self.assertEqual(raw["checks"]["lost_answers"], 0)
        waits = [row["ms"] for row in raw["call_metrics"]["turn_segments"]
                 if row["schema"] == "local_vad_end_to_turn_callback"]
        # Screening turns wait the deployed 2.0 s screening max from the last
        # speaking frame, i.e. 2.0 - 0.25 s (Silero's min silence) after the VAD
        # end event: production's own local_vad_end_to_turn_callback reads
        # ~1748 ms on calls where v1-mini scored the turns incomplete.
        self.assertTrue(waits and min(waits) >= 1700, waits)
        self.assertGreater(high["latency"]["p50"], low["latency"]["p50"] + .5)

    async def test_barge_in_lands_on_actual_bot_audio_and_cuts_it(self):
        from tools import m036_live_scenarios as scenarios
        scenario = scenarios.load("interrupt_every_line")[0]
        # Bot lines long enough (~2 s) that a 0.9 s barge-in lands mid-line.
        raw, metrics, turns, fakes, folder = await self.run_scenario(scenario, seconds_per_char=.06)
        self.assertEqual(raw["errors"], [], raw["errors"])
        starts = [e for e in raw["events"] if e["kind"] == "caller_start" and e.get("turn") not in ("consent", None)]
        bot_starts = [e["t"] for e in raw["events"] if e["kind"] == "bot_audio_start"]
        barge = starts[0]
        anchor = max(t for t in bot_starts if t <= barge["t"])
        self.assertAlmostEqual(barge["t"] - anchor, .9, delta=.08)
        self.assertGreaterEqual(metrics["bot_lines_cut"], 1)
        # Production's stored form of a cut line: the overlap router and the
        # interrupted-credit guard read the part that actually played.
        cut = [r for r in raw["ownership_trace"] if r["kind"] == "assistant_item" and r["interrupted"]]
        self.assertTrue(cut)
        self.assertTrue(all(r["played_text"] is not None for r in cut), cut)
        # Every bot line is barged into, the rig's fallback replies included.
        barges = [e for e in raw["events"] if e["kind"] == "caller_start" and e.get("turn") not in ("consent", None)]
        self.assertTrue(all(abs(e["t"] - max(t for t in bot_starts if t <= e["t"]) - .9) < .1 for e in barges),
                        barges)

    async def test_today_arm_with_children_on_is_still_baseline(self):
        # Flag-OFF equivalence: master forced OFF, child flags ON -> today's providers.
        from tools import m036_live_scenarios as scenarios
        scenario = scenarios.load("one_word")[0]
        overrides = {"PHONE_SAARAS_V4": "on", "PHONE_BULBUL_V4": "on", "PHONE_M036_BUNDLE": "on"}
        raw, metrics, turns, fakes, folder = await self.run_scenario(scenario, overrides=overrides)
        self.assertEqual(fakes.stt_kwargs[0]["model"], "saaras:v3")
        self.assertEqual((fakes.tts_kwargs[0]["model"], fakes.tts_kwargs[0]["speaker"]), ("bulbul:v3", "simran"))
        self.assertEqual(raw["effective_configuration"]["providers"]["stt"], "saaras:v3")

    async def test_new_arm_shim_builds_the_new_profile_with_a_warning(self):
        # A checkout without the S03/S10 seams: the labelled shim (wrapping the
        # vendor factory, here the fake) builds v4 / bulbul:v4-flash, records a
        # warning (so the call can never PASS), and check_effective accepts it.
        # Forced "seams absent", so this runs (never skips) on the bundle too.
        from tools import m036_live_scenarios as scenarios
        with patch.object(self.providers, "missing_seams", lambda phone: (True, True)):
            raw, metrics, turns, fakes, folder = await self.run_scenario(scenarios.load("one_word")[0], arm="new")
        providers = raw["effective_configuration"]["providers"]
        self.assertEqual((providers["stt"], providers["tts"], providers["voice"]),
                         ("saaras:v4", "bulbul:v4-flash", "simran_en_conversation"))
        self.assertTrue(providers["shim_stt"] and providers["shim_tts"])
        self.assertEqual(fakes.stt_kwargs[0]["negative_speech_threshold"], .55)
        self.assertNotIn("temperature", fakes.tts_kwargs[0])
        self.assertTrue(any("S03 seam absent" in w for w in raw["warnings"]))
        self.assertTrue(any("S10 seam absent" in w for w in raw["warnings"]))

    async def test_new_arm_on_todays_providers_is_refused_before_any_audio(self):
        # Seams present but production still builds v3: refused before the
        # first caller clip is synthesized or fed, so nothing is recorded.
        import phone
        from tools import m036_live_scenarios as scenarios
        fakes_seen = []
        original = Fakes.__init__

        def tracking(fakes_self, **kwargs):
            original(fakes_self, **kwargs)
            fakes_seen.append(fakes_self)
        with patch.object(phone, "phone_saaras_v4_enabled", lambda: False, create=True), \
                patch.object(phone, "phone_bulbul_v4_enabled", lambda: False, create=True), \
                patch.object(self.providers, "missing_seams", lambda phone: (False, False)), \
                patch.object(Fakes, "__init__", tracking):
            with self.assertRaises(self.providers.ProfileMismatch):
                await self.run_scenario(scenarios.load("one_word")[0], arm="new")
        fakes = fakes_seen[0]
        self.assertEqual(getattr(fakes, "synth_calls", 0), 0)
        self.assertEqual(list(fakes.heard), [])
        self.assertEqual(fakes.stt_kwargs[0]["model"], "saaras:v3")

    async def test_requests_and_terminal_lines_pass_when_the_bot_behaves(self):
        # A repeat request, an opt-out and an early callback are not answers:
        # a correctly behaving bot must not FAIL on lost/wrong answers.
        from tools import m036_live_evidence as evidence
        from tools import m036_live_scenarios as scenarios
        for name, reasons in (("opt_out", {"candidate_opted_out"}),
                              ("callback_early", {"callback_scheduled", "callback_deferred_in_call",
                                                  "callback_recovery_required"}),
                              ("asks_repeat", None)):
            scenario = scenarios.load(name)[0]
            raw, metrics, turns, fakes, folder = await self.run_scenario(scenario)
            with self.subTest(name=name):
                self.assertEqual(raw["errors"], [], [r for r in raw["ownership_trace"] if r["kind"] == "exception"])
                self.assertEqual((raw["checks"]["lost_answers"], raw["checks"]["wrong_question"]), (0, 0))
                if reasons:
                    self.assertIn(raw["terminal_reason"], reasons)
                else:
                    # The re-ask got the real answer, never "I would rather not say".
                    said = [r["text"] for r in raw["ownership_trace"] if r["kind"] == "caller_oracle"]
                    self.assertIn("I managed operations for five years.", said)
                    self.assertNotIn(self.providers.UNKNOWN_TEXT, said)
                verdict = evidence.evaluate(metrics, scenario.expected)
                self.assertNotIn("lost_answers", " ".join(verdict["failures"]))
                self.assertNotEqual(verdict["status"], "FAIL", verdict)

    async def test_backchannels_land_during_bot_speech(self):
        from tools import m036_live_scenarios as scenarios
        raw, metrics, turns, fakes, folder = await self.run_scenario(
            scenarios.load("constant_backchannels")[0], seconds_per_char=.06)
        spans, start = [], None
        for event in raw["events"]:
            if event["kind"] == "bot_audio_start":
                start = event["t"]
            elif event["kind"] == "bot_audio_end" and start is not None:
                spans.append((start, event["t"]))
                start = None
        backchannels = [e["t"] for e in raw["events"] if e["kind"] == "caller_start" and e.get("backchannel")]
        self.assertEqual(len(backchannels), 2)
        for at in backchannels:
            self.assertTrue(any(begin <= at <= end for begin, end in spans), (at, spans))
        self.assertEqual(raw["usage"]["billed"], False)


class _RecordingFakes(Fakes):
    """Fakes whose speaker LLM records, per request, each item's role and
    whether it is a turn-only item (absent from the agent's own history: the
    turn hook's per-turn instruction lives only in the SDK's temporary
    context), plus whether the strict chat-item clock was active."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.requests = []

    def llm(self):
        return _RecordingLLM(self)


if agents_llm is not None:
    class _RecordingLLM(_FakeLLM):
        def chat(self, *, chat_ctx, tools=None, **kwargs):
            from tools import m036_simulator_sdk as sdkio
            history = getattr(getattr(self.fakes.agent, "chat_ctx", None), "items", None) or []
            known = {getattr(item, "id", None) for item in history}
            factory = agents_llm.ChatMessage.model_fields["created_at"].default_factory
            self.fakes.requests.append({
                "rows": [(getattr(item, "role", None), getattr(item, "id", None) not in known)
                         for item in chat_ctx.items],
                "strict": factory is sdkio._strict_item_stamp})
            return super().chat(chat_ctx=chat_ctx, tools=tools, **kwargs)


class _coarse_sdk_clock:  # noqa: N801 - used as a context manager
    """Stamp SDK chat items with a 1 s host clock: the line and the turn
    instruction of one turn always share a tick, on every host. That is the
    Windows 15.6 ms tie made deterministic. Restores the SDK's own stamp."""

    def __enter__(self):
        import pydantic
        from livekit.agents.llm import chat_context as cc
        real = time.time
        self.saved = {}
        for model in vars(cc).values():
            if (isinstance(model, type) and issubclass(model, pydantic.BaseModel)
                    and "created_at" in model.model_fields):
                self.saved[model] = model.model_fields["created_at"].default_factory
                model.model_fields["created_at"].default_factory = lambda: float(int(real()))
                model.model_rebuild(force=True)
        if not self.saved:
            raise RuntimeError("no SDK chat item model with created_at")
        return self

    def __exit__(self, *exc):
        for model, factory in self.saved.items():
            model.model_fields["created_at"].default_factory = factory
            model.model_rebuild(force=True)
        return False


#: The turn hook adds a developer item; the phone llm_node hands it to the
#: speaker as a system item. Either role, turn-only, is the instruction.
INSTRUCTION_ROLES = frozenset({"developer", "system"})


def _turn_instruction_order_violations(requests):
    """Requests where a turn-only instruction precedes the newest candidate
    line. Production on Linux always sends [..., candidate line, instruction]."""
    bad = []
    for request in requests:
        rows = request["rows"]
        turn_only = [i for i, (role, fresh) in enumerate(rows) if role in INSTRUCTION_ROLES and fresh]
        users = [i for i, (role, _fresh) in enumerate(rows) if role == "user"]
        if turn_only and users and max(users) > min(turn_only):
            bad.append([role for role, _fresh in rows])
    return bad


@unittest.skipUnless(agents_llm is not None or REQUIRED, "livekit-agents is not installed (bare CI)")
class RigChatItemClock(unittest.IsolatedAsyncioTestCase):
    """The rig holds the simulator's strict chat-item clock for every call
    (lane H fixed only the simulator): chat items created in the same host
    clock tick keep creation order, so the turn hook's instruction is sent
    after the candidate's line, as production on Linux sends it."""

    async def asyncSetUp(self):
        from tools import m036_live_providers as providers
        self.providers = providers
        self.root = Path(tempfile.mkdtemp(prefix="s17-clock-"))
        self.addCleanup(shutil.rmtree, self.root, True)

    @staticmethod
    def _sdk_turn():
        """The SDK's own sequence for one candidate turn: the line's message
        is created first, the turn hook then adds its instruction to the
        temporary context, and the SDK inserts the line by ``created_at``."""
        base = agents_llm.ChatContext()
        base.add_message(role="assistant", content="Question?")
        line = agents_llm.ChatMessage(role="user", content=["Answer."])
        turn = base.copy()
        turn.add_message(role="developer", content="Per-turn guidance.")
        turn.insert(line)
        return [item.role for item in turn.items], [item.created_at for item in turn.items]

    def _provider(self):
        return self.providers.RealProviders(ENV, "today", self.root, fakes=Fakes())

    async def test_same_tick_items_keep_creation_order_inside_a_rig_call(self):
        provider = self._provider()

        async def frozen_run(scenario, folder, *, max_seconds):
            with patch("time.time", return_value=1000.0):
                return self._sdk_turn()
        with patch.object(provider, "_run", frozen_run):
            roles, stamps = await provider.run(None, self.root, max_seconds=1)
        self.assertEqual(roles, ["assistant", "user", "developer"])
        self.assertEqual(stamps, sorted(set(stamps)))
        # Control: the same tie without the rig wrapper puts the instruction first.
        base = agents_llm.ChatContext()
        base.add_message(role="assistant", content="Question?", created_at=1000.0)
        line = agents_llm.ChatMessage(role="user", content=["Answer."], created_at=1000.0)
        base.add_message(role="developer", content="Per-turn guidance.", created_at=1000.0)
        base.insert(line)
        self.assertEqual([item.role for item in base.items], ["assistant", "developer", "user"])
        # Restored after the call: the SDK's own time.time stamp is back.
        with patch("time.time", return_value=1000.0):
            self.assertGreater(agents_llm.ChatMessage(role="user", content=["x"]).created_at, 1_600_000_000.0)

    async def test_the_clock_is_restored_when_a_rig_call_raises(self):
        provider = self._provider()

        async def failing_run(scenario, folder, *, max_seconds):
            raise RuntimeError("rig call failed")
        with patch.object(provider, "_run", failing_run), self.assertRaises(RuntimeError):
            await provider.run(None, self.root, max_seconds=1)
        with patch("time.time", return_value=1000.0):
            self.assertGreater(agents_llm.ChatMessage(role="user", content=["x"]).created_at, 1_600_000_000.0)
        self.assertIsNone(self.providers.ACTIVE_TRACE.get())

    async def test_concurrent_rig_calls_share_the_clock_until_the_last_exits(self):
        from tools import m036_simulator_sdk as sdkio
        first, second = self._provider(), self._provider()
        release_first, release_second, both_in = asyncio.Event(), asyncio.Event(), asyncio.Event()
        seen = {}

        def strict_now():
            return agents_llm.ChatMessage.model_fields["created_at"].default_factory is sdkio._strict_item_stamp

        async def run_first(scenario, folder, *, max_seconds):
            await release_first.wait()
            return strict_now()

        async def run_second(scenario, folder, *, max_seconds):
            both_in.set()
            await release_second.wait()
            with patch("time.time", return_value=1000.0):
                return strict_now(), self._sdk_turn()[0]
        with patch.object(first, "_run", run_first), patch.object(second, "_run", run_second):
            a = asyncio.ensure_future(first.run(None, self.root, max_seconds=1))
            b = asyncio.ensure_future(second.run(None, self.root, max_seconds=1))
            await both_in.wait()
            release_first.set()
            seen["first"] = await a
            # The first call has exited; the second still runs on the strict clock.
            release_second.set()
            seen["second"] = await b
        self.assertTrue(seen["first"])
        self.assertEqual(seen["second"], (True, ["assistant", "user", "developer"]))
        self.assertFalse(strict_now())

    async def _clean_call(self):
        from tools import m036_live_scenarios as scenarios
        from tools.m036_phone_simulator import network_forbidden
        from tools import m036_simulator_sdk as sdkio
        scenario = scenarios.load("clean")[0]
        profile, _ = self.providers.arm_environment(ENV, "today", self.providers.production_profile())
        fakes = _RecordingFakes()
        coarse = types.SimpleNamespace(time=lambda real=time.time: float(int(real())))
        with patch.dict(os.environ, profile, clear=False), network_forbidden(), _coarse_sdk_clock(), \
                patch.object(sdkio, "time", coarse):
            async with agents_utils.http_context.open() if hasattr(agents_utils, "http_context") else _null():
                provider = self.providers.RealProviders(ENV, "today", self.root, environment=profile, fakes=fakes)
                provider.initialize()
                folder = self.root / f"clean-{len(list(self.root.iterdir()))}"
                folder.mkdir()
                try:
                    raw = await asyncio.wait_for(provider.run(scenario, folder, max_seconds=150), 160)
                finally:
                    await provider.aclose()
        return raw, fakes

    async def test_a_rig_call_sends_the_line_before_the_instruction_on_a_tied_clock(self):
        raw, fakes = await self._clean_call()
        self.assertEqual(raw["errors"], [], raw["errors"])
        with_instruction = [r for r in fakes.requests
                            if any(role in INSTRUCTION_ROLES and fresh for role, fresh in r["rows"])]
        self.assertTrue(with_instruction, "the turn hook must add a per-turn instruction")
        self.assertTrue(all(r["strict"] for r in fakes.requests), "every request runs on the strict clock")
        self.assertEqual(_turn_instruction_order_violations(fakes.requests), [])
        # Control: the same tied clock without the rig wrapper reproduces the
        # Windows order (instruction before the line), so this test can fail.
        from tools import m036_simulator_sdk as sdkio
        with patch.object(sdkio, "strict_chat_item_clock", contextlib.nullcontext):
            _raw, control = await self._clean_call()
        self.assertFalse(any(r["strict"] for r in control.requests))
        self.assertTrue(_turn_instruction_order_violations(control.requests), control.requests)


class _null:
    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False


if __name__ == "__main__":
    unittest.main()
