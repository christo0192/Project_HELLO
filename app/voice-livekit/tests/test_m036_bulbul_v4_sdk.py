"""Pinned SDK payload/lifecycle proof using synthetic in-memory HTTP/WS only.

Required runs fail on missing/broken imports. max_retry=0 in fault probes isolates
SDK propagation; it does not claim S02's production recovery bounds are met.
"""
from __future__ import annotations

import asyncio
import base64
import copy
import io
import json
import math
import os
import struct
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs, urlsplit

import phone_tts

_REQUIRED = os.getenv("PHONE_BULBUL_V4_SDK_REQUIRED") == "1"
try:
    import aiohttp
    import av
    from livekit import rtc
    from livekit.agents import APIConnectOptions, APIConnectionError, APIStatusError
    from livekit.plugins import sarvam
    from livekit.plugins.sarvam import tts as sdk
    from livekit.plugins.sarvam.version import __version__
    import phone
    _AVAILABLE = isinstance(__version__, str) and isinstance(sdk.TTS, type)
except Exception:
    _AVAILABLE = False


def setUpModule():
    if _REQUIRED and not _AVAILABLE:
        raise AssertionError("PHONE_BULBUL_V4_SDK_REQUIRED=1 requires an importable real Sarvam SDK")


def synthetic_mp3():
    """Encode a local 0.5-second tone through the installed codec, no file I/O."""
    output = io.BytesIO()
    container = av.open(output, mode="w", format="mp3")
    encoder = container.add_stream("libmp3lame", rate=22050)
    encoder.layout = "mono"
    frame = av.AudioFrame(format="s16p", layout="mono", samples=11025)
    frame.sample_rate = 22050
    pcm = b"".join(struct.pack("<h", int(2000 * math.sin(2 * math.pi * 440 * i / 22050)))
                   for i in range(11025))
    frame.planes[0].update(pcm)
    for packet in encoder.encode(frame):
        container.mux(packet)
    for packet in encoder.encode(None):
        container.mux(packet)
    container.close()
    return base64.b64encode(output.getvalue()).decode("ascii")


class MemorySocket:
    def __init__(self, session):
        self.session = session
        self.closed = False
        self.close_code = None
        self.incoming = asyncio.Queue()
        self.sent = []

    async def receive(self, timeout=None):
        return await asyncio.wait_for(self.incoming.get(), timeout) if timeout else await self.incoming.get()

    def deliver(self, payload):
        self.incoming.put_nowait(SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(payload)))

    async def send_str(self, value):
        payload = json.loads(value)
        self.sent.append(payload)
        if payload["type"] != "flush":
            return
        self.session.flushes += 1
        self.session.flushed.set()
        mode = self.session.mode
        if mode == "invalid_voice":
            self.deliver({"type": "error", "data": {"code": "invalid_voice", "message": "synthetic invalid voice"}})
        elif mode == "rate_limit":
            self.deliver({"type": "error", "data": {"code": 429, "message": "rate_limit"}})
        elif mode == "closed":
            self.close_code = 1011
            self.incoming.put_nowait(SimpleNamespace(type=aiohttp.WSMsgType.CLOSED, data=1011, extra="synthetic"))
        elif mode != "stall":
            self.deliver({"type": "audio", "data": {"audio": self.session.audio}})
            if mode != "frame_stall":
                self.deliver({"type": "event", "data": {"event_type": "final"}})

    async def close(self):
        self.closed = True


class MemoryResponse:
    def __init__(self, session):
        self.session = session
        self.status = session.status

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    async def json(self):
        return {"request_id": "synthetic-rest", "audios": [self.session.audio]}

    async def text(self):
        return "synthetic failure"


class MemorySession:
    def __init__(self, audio, mode="normal", status=200):
        self.audio, self.mode, self.status = audio, mode, status
        self.requests, self.posts, self.sockets = [], [], []
        self.flushes = 0
        self.flushed = asyncio.Event()

    async def ws_connect(self, url, **kwargs):
        self.requests.append((url, kwargs))
        if self.mode == "cold_socket":
            raise ConnectionResetError("synthetic cold socket")
        socket = MemorySocket(self)
        self.sockets.append(socket)
        return socket

    def post(self, **kwargs):
        self.posts.append(kwargs)
        return MemoryResponse(self)


@unittest.skipUnless(_AVAILABLE, "real Sarvam SDK unavailable in bare-python suite")
class RealSDKContract(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertEqual(__version__, "1.6.4")
        self.audio = synthetic_mp3()
        self.providers, self.streams, self.sessions = [], [], []
        self.background = set(asyncio.all_tasks())
        self.table = sdk.MODEL_SPEAKER_COMPATIBILITY
        self.original_table = copy.deepcopy(self.table)
        self.original_constructor = sdk.TTS
        self.options = APIConnectOptions(max_retry=0, timeout=1.0)
        self.env = patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "simran_en_conversation"})
        self.env.start()
        # Every provider gets an explicit memory session. Fail immediately if a
        # future path tries to obtain an implicit network-capable session.
        self.network_guard = patch.object(sdk.TTS, "_ensure_session", autospec=True,
                                          side_effect=lambda obj: obj._session)
        self.network_guard.start()

    async def asyncTearDown(self):
        try:
            for stream in self.streams:
                await stream.aclose()
            for provider in self.providers:
                await provider.aclose()
                self.assertFalse(provider._ws_keepalive_tasks)
            await asyncio.sleep(0)
            self.assertTrue(all(socket.closed for session in self.sessions for socket in session.sockets))
            self.assertIs(sdk.TTS, self.original_constructor)
            self.assertIs(sdk.MODEL_SPEAKER_COMPATIBILITY, self.table)
            self.assertEqual(self.table, self.original_table)
            pending = asyncio.all_tasks() - self.background - {asyncio.current_task()}
            # Async-generator finalizers (athrow) may need a few loop turns; a
            # real leak such as a keepalive loop never finishes within the bound.
            if pending:
                await asyncio.wait(pending, timeout=1.0)
            self.assertEqual([task for task in pending if not task.done()], [])
        finally:
            self.network_guard.stop()
            self.env.stop()

    def build(self, *, mode="normal", status=200, **changes):
        session = MemorySession(self.audio, mode=mode, status=status)
        self.sessions.append(session)
        options = dict(enabled=True, model="bulbul:v3", speaker="simran", pace=1.0,
                       temperature=1.0, api_key="synthetic-sdk-key", http_session=session)
        options.update(changes)
        provider = phone_tts.build_phone_tts(sarvam, **options)
        self.providers.append(provider)
        self.assertIs(type(provider), sarvam.TTS)
        return provider, session

    def stream(self, provider, text="Synthetic voice contract sentence."):
        stream = provider.stream(conn_options=self.options)
        self.streams.append(stream)
        stream.push_text(text)
        stream.end_input()
        return stream

    async def consume(self, stream):
        async def collect():
            return [event async for event in stream]
        return await asyncio.wait_for(collect(), 5)

    def assert_payload(self, payload, *, model="bulbul:v4-flash", speaker="simran_en_conversation", temperature=None):
        self.assertEqual(payload["model"], model)
        self.assertEqual(payload["speaker"], speaker)
        self.assertEqual(payload["pace"], 1.0)
        self.assertEqual(payload["target_language_code"], "en-IN")
        self.assertEqual(payload["speech_sample_rate"], 22050)
        self.assertEqual(payload["output_audio_codec"], "mp3")
        if temperature is None:
            self.assertNotIn("temperature", payload)
        else:
            self.assertEqual(payload["temperature"], temperature)

    def assert_audio(self, events):
        self.assertTrue(events)
        self.assertTrue(all(event.frame.sample_rate == 22050 and event.frame.num_channels == 1 for event in events))
        self.assertGreater(sum(event.frame.samples_per_channel for event in events), 0)

    async def test_actual_rest_and_ws_default_payloads_and_decoded_mono_frames(self):
        provider, session = self.build()
        rest = provider.synthesize("Synthetic REST sentence.", conn_options=self.options)
        self.streams.append(rest)
        self.assert_audio(await self.consume(rest))
        self.assert_payload(session.posts[0]["json"])
        self.assert_audio(await self.consume(self.stream(provider)))
        config = session.sockets[0].sent[0]
        self.assertEqual(config["type"], "config")
        self.assert_payload(config["data"])
        self.assertEqual(parse_qs(urlsplit(session.requests[0][0]).query)["model"], ["bulbul:v4-flash"])
        self.assertEqual(session.flushes, 1)
        self.assertEqual(provider.num_channels, 1)

    async def test_pinned_sdk_skips_v4_speaker_validation_so_local_allowlist_gates(self):
        # The plugin accepts a v3-only short name on v4 (in-band dead air), so
        # the phone allowlist must reject it before construction.
        self.assertNotIn(phone_tts.V4_MODEL, sdk.MODEL_SPEAKER_COMPATIBILITY)
        session = MemorySession(self.audio)
        self.sessions.append(session)
        unchecked = sarvam.TTS(model=phone_tts.V4_MODEL, speaker="simran",
                               api_key="synthetic-sdk-key", http_session=session)
        self.providers.append(unchecked)
        self.assertEqual(unchecked._opts.speaker, "simran")
        with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": "simran"}):
            provider, _ = self.build()
        self.assertEqual((provider._opts.model, provider._opts.speaker), ("bulbul:v3", "simran"))
        self.assertTrue(provider.phone_tts_release_blocked)

    async def test_off_and_invalid_voice_use_complete_v3_profile_on_both_transports(self):
        for enabled, voice in ((False, "simran_en_conversation"), (True, "invalid")):
            with patch.dict(os.environ, {"PHONE_BULBUL_V4_VOICE": voice}):
                provider, session = self.build(enabled=enabled)
            self.assertEqual(bool(getattr(provider, "phone_tts_release_blocked", False)), enabled)
            rest = provider.synthesize("Synthetic rollback sentence.", conn_options=self.options)
            self.streams.append(rest)
            self.assert_audio(await self.consume(rest))
            self.assert_audio(await self.consume(self.stream(provider)))
            for payload in (session.posts[0]["json"], session.sockets[0].sent[0]["data"]):
                self.assert_payload(payload, model="bulbul:v3", speaker="simran", temperature=1.0)

    async def test_option_copy_isolation_and_browser_temperature_in_both_creation_orders(self):
        for phone_first in (True, False):
            order = (True, False) if phone_first else (False, True)
            providers = {}
            for enabled in order:
                provider, session = self.build(enabled=enabled, temperature=0.8)
                providers[enabled] = provider
                stream = self.stream(provider)
                self.assertIsNot(stream._opts, provider._opts)
                before = copy.copy(stream._opts)
                provider.update_options(pace=0.9)
                self.assertEqual(stream._opts, before)
                self.assert_audio(await self.consume(stream))
                payload = session.sockets[0].sent[0]["data"]
                self.assert_payload(payload, model="bulbul:v4-flash" if enabled else "bulbul:v3",
                                    speaker="simran_en_conversation" if enabled else "simran",
                                    temperature=None if enabled else 0.8)
            self.assertIsNot(providers[True]._opts, providers[False]._opts)

    async def test_synthetic_narrowband_resampling_keeps_rate_channels_and_duration(self):
        provider, _ = self.build()
        events = await self.consume(self.stream(provider))
        resampler = rtc.AudioResampler(input_rate=22050, output_rate=8000, num_channels=1)
        output = []
        for event in events:
            output.extend(resampler.push(event.frame))
        output.extend(resampler.flush())
        self.assertTrue(output)
        self.assertTrue(all(frame.sample_rate == 8000 and frame.num_channels == 1 for frame in output))
        original = sum(event.frame.samples_per_channel for event in events) / 22050
        converted = sum(frame.samples_per_channel for frame in output) / 8000
        self.assertLess(abs(original - converted), 0.02)

    async def test_cold_socket_429_invalid_voice_and_socket_death_propagate_without_profile_switch(self):
        for mode in ("cold_socket", "rate_limit", "invalid_voice", "closed"):
            with self.subTest(mode=mode):
                provider, session = self.build(mode=mode)
                stream = self.stream(provider)
                with self.assertRaises((APIConnectionError, APIStatusError)):
                    await self.consume(stream)
                await stream.aclose()
                self.assertTrue(stream._task.done())
                self.assertEqual(len(session.requests), 1)
                self.assertEqual(provider._opts.model, "bulbul:v4-flash")
                self.assertFalse(provider.phone_tts_release_blocked)
                self.assertLessEqual(session.flushes, 1)

    async def test_rest_429_propagates_one_request(self):
        provider, session = self.build(status=429)
        stream = provider.synthesize("Synthetic request.", conn_options=self.options)
        self.streams.append(stream)
        with self.assertRaises(APIStatusError) as caught:
            await self.consume(stream)
        self.assertEqual(caught.exception.status_code, 429)
        self.assertEqual(len(session.posts), 1)

    async def test_no_frame_stall_cancel_closes_stream_without_worker_output(self):
        provider, session = self.build(mode="stall")
        stream = self.stream(provider)
        task = asyncio.create_task(self.consume(stream))
        await asyncio.wait_for(session.flushed.wait(), 2)
        self.assertFalse(task.done())
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        await stream.aclose()
        self.assertTrue(stream._task.done())
        # A cancelled stalled socket is evicted, never returned for reuse by the
        # next reply; the provider (session teardown) then closes it.
        self.assertEqual(len(session.sockets), 1)
        stalled = session.sockets[0]
        self.assertNotIn(stalled, provider._pool._available)
        self.assertNotIn(stalled, provider._pool._connections)
        await provider.aclose()
        self.assertTrue(stalled.closed)
        self.assertEqual(session.flushes, 1)

    def phone_agent(self, provider):
        owner = self

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions
                self.chat_ctx = SimpleNamespace(items=[])

            async def tts_node(self, text, model_settings):
                stream = provider.stream(conn_options=owner.options)
                owner.streams.append(stream)
                try:
                    async for chunk in text:
                        stream.push_text(chunk)
                    stream.end_input()
                    async for event in stream:
                        yield event.frame
                finally:
                    await stream.aclose()

        return phone.phone_agent_class(BaseAgent)(
            "synthetic system", client=SimpleNamespace(), attempt_id="synthetic-attempt",
            say=AsyncMock(), on_user_turn=lambda *args: None, native_turns=True)

    async def test_real_phone_early_flush_cold_warm_no_missing_or_duplicate_text(self):
        provider, session = self.build()
        agent = self.phone_agent(provider)
        prefix, tail = "Thanks for explaining that.", " What is your notice period?"
        for iteration in range(2):
            release, first = asyncio.Event(), asyncio.Event()
            frames = []

            async def source():
                yield prefix
                await release.wait()
                yield tail

            async def consume():
                async for frame in agent.tts_node(source(), None):
                    frames.append(frame)
                    first.set()

            with patch.dict(os.environ, {"PHONE_TTS_FLUSH_MIN_CHARS": "35"}):
                task = asyncio.create_task(consume())
                try:
                    await asyncio.wait_for(first.wait(), 3)
                    self.assertFalse(release.is_set())
                    release.set()
                    await asyncio.wait_for(task, 3)
                finally:
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
            self.assertTrue(frames)
            self.assertEqual(session.flushes, (iteration + 1) * 2)
        sent = [message["data"]["text"] for socket in session.sockets for message in socket.sent
                if message["type"] == "text"]
        self.assertEqual(" ".join(" ".join(sent).split()), " ".join(" ".join([prefix + tail] * 2).split()))
        self.assertEqual(len(session.requests), 1, "warm fragments should reuse the same socket")

    async def test_first_frame_before_worker_output_stall_and_cancellation_do_not_imply_delivery(self):
        provider, session = self.build(mode="frame_stall")
        agent = self.phone_agent(provider)
        agent._reply_generation = 17
        seen, hold = asyncio.Event(), asyncio.Event()
        observations, worker_output, delivered = [], [], []

        async def frame_observed(generation, monotonic, wall):
            observations.append(generation)
            seen.set()
            await hold.wait()

        agent._on_tts_first_frame = frame_observed
        agent._on_reply_delivered = delivered.append

        async def source():
            yield "Synthetic first frame sentence."

        async def drive():
            async for frame in agent.tts_node(source(), None):
                worker_output.append(frame)

        with patch.dict(os.environ, {"PHONE_TTS_FLUSH_MIN_CHARS": "35"}):
            task = asyncio.create_task(drive())
            try:
                await asyncio.wait_for(seen.wait(), 3)
                self.assertEqual(observations, [17])
                self.assertEqual(worker_output, [])
                self.assertEqual(delivered, [])
                self.assertEqual(agent._reply_generation, 17)
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                hold.set()
                # The session owns provider teardown; retire every stream even
                # when cancellation occurs while a node callback is suspended.
                await provider.aclose()
        self.assertTrue(all(stream._task.done() for stream in self.streams))
        self.assertTrue(all(socket.closed for socket in session.sockets))
        self.assertEqual(worker_output, [])
        self.assertEqual(delivered, [])


if __name__ == "__main__":
    unittest.main()
