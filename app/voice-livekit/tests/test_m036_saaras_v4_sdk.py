"""Required pinned-SDK contract: real constructors/streams, fake in-memory I/O.

No socket, provider call, package edit or installation. Setting
PHONE_SAARAS_V4_SDK_REQUIRED=1 converts absent/broken SDK imports to failure.
"""
from __future__ import annotations

import asyncio
import copy
import dataclasses
import json
import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

import phone_stt

_REQUIRED = os.getenv("PHONE_SAARAS_V4_SDK_REQUIRED") == "1"
try:
    import aiohttp
    from livekit.agents import stt as events
    from livekit.plugins import sarvam
    from livekit.plugins.sarvam import stt as sdk
    from livekit.plugins.sarvam.version import __version__
    _AVAILABLE = isinstance(__version__, str) and isinstance(sdk.MODEL_CONFIGS, dict)
except Exception:
    _AVAILABLE = False


def setUpModule():
    if _REQUIRED and not _AVAILABLE:
        raise AssertionError("PHONE_SAARAS_V4_SDK_REQUIRED=1 requires an importable real Sarvam SDK")


class MemorySocket:
    def __init__(self):
        self.closed = False
        self.incoming = asyncio.Queue()
        self.sent = []

    async def receive(self):
        return await self.incoming.get()

    async def send_str(self, value):
        self.sent.append(value)

    async def close(self):
        self.closed = True

    def deliver(self, payload):
        self.incoming.put_nowait(SimpleNamespace(type=aiohttp.WSMsgType.TEXT, data=json.dumps(payload)))


class MemorySession:
    def __init__(self):
        self.closed = False
        self.requests = []
        self.connections = asyncio.Queue()

    async def ws_connect(self, url, *, headers):
        socket = MemorySocket()
        self.requests.append((url, headers, socket))
        self.connections.put_nowait(socket)
        return socket

    async def close(self):
        self.closed = True


@unittest.skipUnless(_AVAILABLE, "real Sarvam SDK unavailable in bare-python suite")
class RealSDKContract(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.assertEqual(__version__, "1.6.4")
        self.original_configs = copy.deepcopy(sdk.MODEL_CONFIGS)
        self.original_table = sdk.MODEL_CONFIGS
        self.original_functions = {name: getattr(sdk, name) for name in (
            "_get_model_config", "_model_supports_mode", "_model_supports_vad_params", "_build_websocket_url")}
        self.original_stream = sdk.STT.stream
        self.original_connection = sdk.SpeechStream._run_connection
        self.sessions = []
        self.streams = []
        self.providers = []
        self.background = set(asyncio.all_tasks())

        def session_factory(*args, **kwargs):
            session = MemorySession()
            self.sessions.append(session)
            return session
        self.session_patch = patch.object(sdk.aiohttp, "ClientSession", side_effect=session_factory)
        self.session_patch.start()

    async def asyncTearDown(self):
        try:
            for stream in self.streams:
                await stream.aclose()
            for provider in self.providers:
                await provider.aclose()
            await asyncio.sleep(0)
            self.assertTrue(all(session.closed for session in self.sessions))
            self.assertTrue(all(socket.closed for session in self.sessions for _, _, socket in session.requests))
            self.assertIs(sdk.MODEL_CONFIGS, self.original_table)
            self.assertEqual(sdk.MODEL_CONFIGS, self.original_configs)
            for name, fn in self.original_functions.items():
                self.assertIs(getattr(sdk, name), fn)
            self.assertIs(sdk.STT.stream, self.original_stream)
            self.assertIs(sdk.SpeechStream._run_connection, self.original_connection)
            pending = asyncio.all_tasks() - self.background - {asyncio.current_task()}
            self.assertEqual([task for task in pending if not task.done()], [])
        finally:
            self.session_patch.stop()

    def phone(self, **overrides):
        args = dict(enabled=True, model="saaras:v3", language="hi-IN", options={},
                    api_key="synthetic-sdk-key")
        args.update(overrides)
        provider = phone_stt.build_phone_stt(sarvam, **args)
        self.providers.append(provider)
        return provider

    def plain(self, model, **kwargs):
        provider = sarvam.STT(model=model, language="hi-IN", api_key="synthetic-sdk-key", **kwargs)
        self.providers.append(provider)
        return provider

    async def connect(self, provider):
        stream = provider.stream()
        self.streams.append(stream)
        session = self.sessions[-1]
        socket = await asyncio.wait_for(session.connections.get(), 2)
        query = parse_qs(urlsplit(session.requests[-1][0]).query)
        return stream, session, socket, query

    def assert_phone_query(self, query, model="saaras:v4"):
        self.assertEqual(query["model"], [model])
        self.assertEqual(query["language-code"], ["hi-IN"])
        self.assertEqual(query["mode"], ["transcribe"])
        self.assertEqual(query["negative_speech_threshold"], ["0.55"])
        self.assertEqual(query["negative_frames_count"], ["22"])
        self.assertEqual(query["negative_frames_window"], ["28"])

    async def test_real_connection_carries_atomic_v4_phone_profile(self):
        provider = self.phone(options={"mode": "translate", "negative_frames_count": 1})
        _, session, _, query = await self.connect(provider)
        self.assert_phone_query(query)
        self.assertEqual(provider.phone_stt_profile, "local_v4")
        self.assertEqual(session.requests[0][1]["api-subscription-key"], "synthetic-sdk-key")
        self.assertNotIn("synthetic-sdk-key", session.requests[0][0])

    async def test_unpatched_v4_negative_control_omits_mode_and_phone_params(self):
        _, _, _, query = await self.connect(self.plain("saaras:v4", **phone_stt.PHONE_PARAMS))
        self.assertEqual(query["model"], ["saaras:v4"])
        for name in phone_stt.PHONE_PARAMS:
            self.assertNotIn(name, query)

    async def test_off_preserves_model_language_and_all_provider_options(self):
        options = dict(mode="verbatim", negative_speech_threshold=0.4,
                       negative_frames_count=9, negative_frames_window=13, high_vad_sensitivity=True)
        off = self.phone(enabled=False, options=options)
        plain = self.plain("saaras:v3", **options)
        self.assertIs(type(off), sarvam.STT)
        self.assertEqual(dataclasses.asdict(off._opts), dataclasses.asdict(plain._opts))
        self.assertEqual((await self.connect(off))[3], (await self.connect(plain))[3])

    async def _isolation(self, phone_first):
        order = ("phone", "browser", "r1") if phone_first else ("browser", "r1", "phone")
        providers = {}
        streams = {}
        for kind in order:
            provider = self.phone() if kind == "phone" else self.plain("saaras:v3" if kind == "browser" else "saaras:v4")
            providers[kind] = provider
            stream, session, _, query = await self.connect(provider)
            streams[kind] = (stream, session, query)
            if kind == "phone":
                self.assert_phone_query(query)
            else:
                for name in phone_stt.PHONE_PARAMS:
                    if name != "mode":
                        self.assertNotIn(name, query)
                self.assertEqual("mode" in query, kind == "browser")
            self.assertEqual(sdk.MODEL_CONFIGS, self.original_configs)

        # Re-entry into the actual connection method uses the same local globals.
        # The pinned SDK exits on update_options; its owner recreates streams.
        # Exercise both that re-creation and explicit connection re-entry here.
        for kind in reversed(order):
            stream, session, original_query = streams[kind]
            stream.update_options(language="hi-IN", model=stream._opts.model)
            await asyncio.wait_for(stream._task, 2)
            task = asyncio.create_task(stream._run_connection())
            try:
                await asyncio.wait_for(session.connections.get(), 2)
                reentered = parse_qs(urlsplit(session.requests[-1][0]).query)
                self.assertEqual(reentered, original_query)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
            recreated = (await self.connect(providers[kind]))[3]
            self.assertEqual(recreated, original_query)
        second = self.phone()
        self.assert_phone_query((await self.connect(second))[3])
        self.assertIsNot(type(second), type(providers["phone"]))

    async def test_browser_r1_first_phone_second_stream_and_reconnect_isolation(self):
        await self._isolation(False)

    async def test_phone_first_browser_r1_second_stream_and_reconnect_isolation(self):
        await self._isolation(True)

    async def test_native_v4_config_is_never_replaced_and_builds_actual_url(self):
        native = copy.deepcopy(sdk.MODEL_CONFIGS["saaras:v3"])
        with patch.dict(sdk.MODEL_CONFIGS, {"saaras:v4": native}):
            provider = self.phone()
            self.assertIs(type(provider), sarvam.STT)
            self.assertIs(sdk.MODEL_CONFIGS["saaras:v4"], native)
            self.assertEqual(provider.phone_stt_profile, "native_v4")
            self.assert_phone_query((await self.connect(provider))[3])

    async def test_unsupported_version_and_malformed_native_build_known_v3_url(self):
        native_english = dataclasses.replace(sdk.MODEL_CONFIGS["saaras:v3"], allowed_languages={"en-IN"})
        for override, native in (({"version": "1.6.5"}, None), ({}, None), ({}, native_english)):
            with self.subTest(override=override, native=native), patch.dict(sdk.MODEL_CONFIGS, {"saaras:v4": native}):
                statuses = []
                provider = self.phone(diagnostic=statuses.append, **override)
                self.assertTrue(provider.phone_stt_release_blocked)
                self.assertEqual(statuses, ["release_blocked"])
                self.assertIs(sdk.MODEL_CONFIGS["saaras:v4"], native)
                self.assert_phone_query((await self.connect(provider))[3], model="saaras:v3")

    async def test_final_delivery_and_empty_payload_observation_limit(self):
        stream, _, socket, _ = await self.connect(self.phone())
        socket.deliver({"type": "events", "data": {"signal_type": "START_SPEECH"}})
        socket.deliver({"type": "data", "data": {"transcript": "", "language_code": "hi-IN"}})
        socket.deliver({"type": "data", "data": {"transcript": "synthetic one", "language_code": "hi-IN"}})
        socket.deliver({"type": "data", "data": {"transcript": "synthetic two", "language_code": "hi-IN"}})
        socket.deliver({"type": "events", "data": {"signal_type": "END_SPEECH"}})
        emitted = []
        diag = phone_stt.FinalDiagnostics(lambda *row: emitted.append(row))
        delivered = []
        while True:
            event = await asyncio.wait_for(stream.__anext__(), 2)
            if event.type == events.SpeechEventType.START_OF_SPEECH:
                diag.state("speaking")
            elif event.type == events.SpeechEventType.FINAL_TRANSCRIPT:
                delivered.append(event.alternatives[0].text)
                diag.final(nonempty=bool(event.alternatives[0].text.strip()))
            elif event.type == events.SpeechEventType.END_OF_SPEECH:
                diag.state("listening")
                break
        diag.close()
        self.assertEqual(delivered, ["synthetic one", "synthetic two"])
        self.assertEqual(diag.counts, dict(final=2, empty_final=0, fragment=1, no_final=0))
        self.assertNotIn("synthetic", repr(emitted))
        self.assertNotIn("synthetic", repr({key: value for key, value in vars(diag).items() if key != "emit"}))


if __name__ == "__main__":
    unittest.main()
