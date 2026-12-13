"""R1's Inworld TTS-2 voice (owner decision 2026-12-13): markup safety, tags, streams, fallback.

The pure cases (the sanitiser, the tag, the tokenizer wrapper, the phone lane's independence) run
everywhere.  The SDK cases build the REAL plugin TTS with a dummy key and never touch the network:
the connection pool is replaced by a fake that records what the plugin would send and answers the
way the server would.  They skip on bare CI and run, with no skip allowed, in the
``Test R1 SDK contract`` step of ``quality.yml``.  No case needs an Inworld key; the live checks
live in ``tools/r1_inworld_smoke.py``.
"""
from __future__ import annotations

import ast
import asyncio
import dataclasses
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import phone_tts
import r1_inworld
import r1_tts
from r1_inworld import (
    MAX_TOKEN_CHARS,
    TaggingSentenceStream,
    TaggingSentenceTokenizer,
    prepare,
    sanitize,
    split_long,
    style_tag,
)

try:
    import aiohttp
    from livekit.agents import APIConnectOptions, APIConnectionError, APIError, APIStatusError
    from livekit.agents import DEFAULT_API_CONNECT_OPTIONS, APITimeoutError
    from livekit.agents.tokenize import basic as basic_tokenize
    from livekit.plugins import inworld
    from livekit.plugins import sarvam

    import r1_session  # noqa: F401 - at load, so the first async test is not flagged as slow
    from tests import test_r1_core  # noqa: F401
except ImportError:  # bare CI
    inworld = sarvam = aiohttp = basic_tokenize = None
    APIConnectOptions = APIConnectionError = APIError = APIStatusError = APITimeoutError = None
    DEFAULT_API_CONNECT_OPTIONS = None

VOICE_ENV = (
    "R1_INTERVIEWER_DEX",
    "R1_INTERVIEWER_LEXY",
    "R1_TTS_PROFILE",
    "R1_TTS_INTERVIEWER_VOICE",
    "R1_TTS_LEARNER_VOICE",
    "R1_INWORLD_INTERVIEWER_STYLE",
    "R1_INWORLD_LEARNER_STYLE",
    "R1_INWORLD_DELIVERY_MODE",
    "INWORLD_API_KEY",
    "SARVAM_TTS_MODEL",
    "SARVAM_TTS_VOICE",
)
INTERVIEWER_TAG = "[" + r1_tts.INWORLD_DEFAULT_STYLES["interviewer"] + "]"
LEARNER_TAG = "[" + r1_tts.INWORLD_DEFAULT_STYLES["learner"] + "]"


class EnvCase(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in VOICE_ENV:
            os.environ.pop(key, None)


# --------------------------------------------------------------------------- pure cases


class TestSanitize(unittest.TestCase):
    def test_markup_characters_are_removed_and_nothing_else_changes(self) -> None:
        cases = [
            ("[laugh] Okay, fine.", "laugh Okay, fine."),
            ("I [really] mean it.", "I really mean it."),
            ("unfinished [tag", "unfinished tag"),
            ("a *bold* and **strong** word", "a bold and strong word"),
            ("<break time=\"1s\" /> pause", "break time=\"1s\"   pause"),
            ("non-ML/DS roles", "non-ML DS roles"),
            ("/kæt/ is IPA", " kæt  is IPA"),
            ("$500/$1000/$1500 plans", "$500 $1000 $1500 plans"),
            ("open 24/7, rated 9/10", "open 24/7, rated 9/10"),
            ("EMI/0% for 12 months", "EMI 0% for 12 months"),
            ("1/", "1 "),
            ("/2", " 2"),
            ("and/or", "and or"),
        ]
        for raw, expected in cases:
            with self.subTest(raw=raw):
                self.assertEqual(sanitize(raw), expected)

    def test_ordinary_text_is_byte_identical(self) -> None:
        for text in (
            "Hi, I'm Lexy. Let's begin with your background.",
            "The course is $9,000, or EMI from Rs. 4,500 a month (0% interest).",
            "IK, LinkedIn, EMI and RAHUL keep their capitals.",
            "  leading and trailing space  \n",
            "Quotes \"like this\", 'this', em dash — and ellipsis…",
            "",
        ):
            with self.subTest(text=text):
                self.assertEqual(sanitize(text), text)

    def test_style_tag(self) -> None:
        self.assertEqual(style_tag("speak warmly"), "[speak warmly]")
        for empty in ("", None, 0):
            self.assertEqual(style_tag(empty), "")


class TestSplitLong(unittest.TestCase):
    def test_a_long_token_is_cut_at_spaces_and_concatenates_back(self) -> None:
        text = ("word " * 600).strip()  # about 3000 characters
        pieces = split_long(text)
        self.assertEqual("".join(pieces), text)
        self.assertGreater(len(pieces), 3)
        for piece in pieces:
            self.assertLessEqual(len(piece), MAX_TOKEN_CHARS)
        for piece in pieces[:-1]:
            self.assertTrue(piece.endswith(" "), piece[-10:])  # never mid-word

    def test_a_short_token_is_one_piece_and_no_space_is_a_hard_cut(self) -> None:
        self.assertEqual(split_long("Hello there."), ["Hello there."])
        blob = "x" * 2000
        pieces = split_long(blob)
        self.assertEqual("".join(pieces), blob)
        self.assertTrue(all(len(piece) <= MAX_TOKEN_CHARS for piece in pieces))

    def test_the_first_piece_has_its_own_limit(self) -> None:
        text = "ab " * 400
        pieces = split_long(text, first_limit=100)
        self.assertLessEqual(len(pieces[0]), 100)
        self.assertEqual("".join(pieces), text)


class TestPrepare(EnvCase):
    def test_the_role_tag_goes_first_and_the_text_is_sanitised(self) -> None:
        os.environ["R1_TTS_PROFILE"] = "inworld"
        voices = r1_tts.r1_voice_set()
        self.assertEqual(
            prepare("  Hi [there], *Asha*.", voices.kwargs("interviewer")),
            INTERVIEWER_TAG + " Hi there, Asha.",
        )
        self.assertEqual(prepare("Hmm.", voices.kwargs("learner")), LEARNER_TAG + " Hmm.")

    def test_no_style_or_nothing_to_speak_means_no_tag(self) -> None:
        self.assertEqual(prepare("Hello.", {"style": ""}), "Hello.")
        self.assertEqual(prepare("  ", {"style": "speak warmly"}), "  ")
        self.assertEqual(prepare("[*]", {"style": "speak warmly"}), "")


class _Token:
    """What a sentence stream yields (``TokenData`` has the same two fields)."""

    def __init__(self, token: str, segment_id: str = "seg") -> None:
        self.token = token
        self.segment_id = segment_id


@dataclasses.dataclass
class _DataToken:
    segment_id: str = ""
    token: str = ""


class _FakeInnerStream:
    def __init__(self, tokens) -> None:
        self.tokens = list(tokens)
        self.calls: list = []

    def push_text(self, text: str) -> None:
        self.calls.append(("push_text", text))

    def flush(self) -> None:
        self.calls.append(("flush",))

    def end_input(self) -> None:
        self.calls.append(("end_input",))

    async def aclose(self) -> None:
        self.calls.append(("aclose",))

    def __aiter__(self):
        async def gen():
            for token in self.tokens:
                await asyncio.sleep(0)
                yield token

        return gen()


class _FakeInnerTokenizer:
    def __init__(self, tokens) -> None:
        self.tokens = tokens
        self.opened: list = []

    def stream(self, *, language=None):
        stream = _FakeInnerStream(self.tokens)
        self.opened.append(stream)
        return stream

    def tokenize(self, text, *, language=None):
        return [text]


async def _drain(stream) -> list[str]:
    return [event.token async for event in stream]


class TestTaggingStream(unittest.IsolatedAsyncioTestCase):
    async def test_the_tag_goes_on_the_first_non_blank_token_only(self) -> None:
        sent: list[str] = []
        inner = _FakeInnerStream(
            [_Token(" "), _Token("Hi, I'm Lexy. "), _Token("Let's begin with your background.")]
        )
        stream = TaggingSentenceStream(inner, tag="[speak warmly]", on_sent=lambda: sent.append("x"))
        tokens = await _drain(stream)
        self.assertEqual(
            tokens, [" ", "[speak warmly] Hi, I'm Lexy. ", "Let's begin with your background."]
        )
        self.assertEqual(sent, ["x"])  # once, at the first tagged token
        self.assertNotIn("[speak warmly]", tokens)  # never a token of its own
        self.assertEqual(sum(token.count("[speak warmly]") for token in tokens), 1)

    async def test_input_passes_through_unchanged(self) -> None:
        inner = _FakeInnerStream([])
        stream = TaggingSentenceStream(inner, tag="[x]")
        stream.push_text("[raw] text *as pushed*")
        stream.flush()
        stream.end_input()
        await stream.aclose()
        self.assertEqual(
            inner.calls,
            [("push_text", "[raw] text *as pushed*"), ("flush",), ("end_input",), ("aclose",)],
        )

    async def test_each_token_is_sanitised_and_emptied_tokens_are_dropped(self) -> None:
        inner = _FakeInnerStream([_Token("**"), _Token("[laugh] Sure, 24/7 and/or *now*."),
                                  _Token(" <b>Bye</b>.")])
        tokens = await _drain(TaggingSentenceStream(inner, tag="[t]"))
        self.assertEqual(tokens, ["[t] laugh Sure, 24/7 and or now.", " bBye b."])

    async def test_no_tag_leaves_every_token_as_sanitised(self) -> None:
        inner = _FakeInnerStream([_Token("  Hello there. "), _Token("Bye.")])
        tokens = await _drain(TaggingSentenceStream(inner, tag=""))
        self.assertEqual(tokens, ["  Hello there. ", "Bye."])

    async def test_a_long_first_token_is_split_with_the_tag_inside_the_limit(self) -> None:
        tag = "[" + "a" * 160 + "]"
        long_text = ("sentence " * 300).strip()
        inner = _FakeInnerStream([_Token(long_text)])
        tokens = await _drain(TaggingSentenceStream(inner, tag=tag))
        self.assertTrue(tokens[0].startswith(tag + " sentence"))
        for token in tokens:
            self.assertLessEqual(len(token), MAX_TOKEN_CHARS)
        self.assertEqual("".join(tokens), tag + " " + long_text)

    async def test_a_dataclass_token_keeps_its_type_and_segment(self) -> None:
        inner = _FakeInnerStream([_DataToken(segment_id="s1", token="Hello [there].")])
        events = [event async for event in TaggingSentenceStream(inner, tag="[t]")]
        self.assertEqual(events, [_DataToken(segment_id="s1", token="[t] Hello there.")])

    async def test_the_tokenizer_takes_the_tag_of_the_running_attempt(self) -> None:
        tokenizer = TaggingSentenceTokenizer(_FakeInnerTokenizer([_Token("Hello.")]))
        # Outside an attempt: no tag.
        self.assertEqual(await _drain(tokenizer.stream()), ["Hello."])

        async def in_attempt() -> tuple[list[str], bool]:
            attempt = r1_inworld._Attempt("[speak warmly]")
            r1_inworld._ATTEMPT.set(attempt)
            tokens = await _drain(tokenizer.stream())
            return tokens, attempt.sent.is_set()

        tokens, sent = await asyncio.create_task(in_attempt())
        self.assertEqual(tokens, ["[speak warmly] Hello."])
        self.assertTrue(sent)
        self.assertIsNone(r1_inworld._ATTEMPT.get())  # the task's own context only
        self.assertEqual(tokenizer.tokenize("a [b] c"), ["a b c"])


class TestModuleSurface(unittest.TestCase):
    def test_the_module_imports_only_stdlib_and_r1_tts_at_import_time(self) -> None:
        tree = ast.parse(Path(r1_inworld.__file__).read_text(encoding="utf-8"))
        top_level = set()
        for node in tree.body:
            if isinstance(node, ast.Import):
                top_level.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                top_level.add((node.module or "").split(".")[0])
        self.assertEqual(
            top_level,
            {"__future__", "asyncio", "contextlib", "contextvars", "dataclasses", "functools",
             "types", "typing", "r1_tts"},
        )

    def test_the_worker_ships_the_module_and_the_plugin(self) -> None:
        dockerfile = (HERE / "Dockerfile").read_text(encoding="utf-8")
        copy = next(line for line in dockerfile.splitlines() if line.startswith("COPY agent.py"))
        self.assertIn("r1_inworld.py", copy.split())
        requirements = (HERE / "requirements.txt").read_text(encoding="utf-8").splitlines()
        self.assertIn("livekit-plugins-inworld==1.6.4", requirements)

    def test_no_timestamps_and_no_aligned_transcript_anywhere_in_r1(self) -> None:
        # The tag never reaches a transcript: R1 never asks Inworld for timestamps and never
        # turns on the SDK's TTS-aligned transcript.
        for name in ("r1_inworld.py", "r1_session.py", "r1_sarvam.py", "r1_linecache.py"):
            source = (HERE / name).read_text(encoding="utf-8")
            self.assertNotIn("use_tts_aligned_transcript", source, name)
            self.assertNotIn("timestamp_type=", source, name)


class TestPhoneLaneIsUntouched(EnvCase):
    """The phone bot must not change: no phone module reads the R1 voice code, and the phone TTS
    is built with the same arguments whatever ``R1_TTS_PROFILE`` says."""

    def test_no_phone_module_imports_the_r1_voice_modules(self) -> None:
        for path in sorted(HERE.glob("phone*.py")):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            imported = set()
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    imported.update(alias.name.split(".")[0] for alias in node.names)
                elif isinstance(node, ast.ImportFrom):
                    imported.add((node.module or "").split(".")[0])
            with self.subTest(module=path.name):
                self.assertTrue(imported.isdisjoint({"r1_tts", "r1_sarvam", "r1_inworld"}))
                self.assertNotIn("inworld", path.read_text(encoding="utf-8").lower())

    def test_the_phone_tts_build_is_the_same_under_the_inworld_profile(self) -> None:
        class Provider:
            def __init__(self) -> None:
                self.calls: list[dict] = []

            def TTS(self, **kwargs):  # noqa: N802 - the plugin's name
                self.calls.append(kwargs)
                return mock.Mock()

        def builds() -> list[dict]:
            provider = Provider()
            for enabled in (False, True):
                phone_tts.build_phone_tts(
                    provider, enabled=enabled, model="bulbul:v3", speaker="simran", pace=1.0,
                    temperature=1.0,
                )
            return provider.calls

        baseline = builds()
        os.environ.update({
            "R1_TTS_PROFILE": "inworld",
            "R1_TTS_INTERVIEWER_VOICE": "Zadia",
            "R1_TTS_LEARNER_VOICE": "Zadia",
            "R1_INWORLD_INTERVIEWER_STYLE": "speak slowly",
            "R1_INWORLD_DELIVERY_MODE": "CREATIVE",
            "INWORLD_API_KEY": "test-key-not-real",
        })
        self.assertEqual(builds(), baseline)
        self.assertEqual(len(baseline), 2)
        for kwargs in baseline:
            self.assertNotIn("provider", kwargs)
            self.assertNotIn("voice", kwargs)


# ---------------------------------------------------------------------------- SDK cases


@dataclasses.dataclass
class _Context:
    context_id: str
    emitter: object
    waiter: asyncio.Future
    voice: str
    delivery_mode: object
    model: str


class _FakeConnection:
    """What the plugin's ``_InworldConnection`` would do, answered like the server.

    ``mode``: ``speak`` (audio when the context is closed, i.e. all text is in), ``silent``
    (never answers: the concurrency-limit shape), ``fail_first`` (the first context fails in
    band, the rest speak).
    """

    def __init__(self, mode: str = "speak") -> None:
        self.mode = mode
        self.contexts: dict[str, _Context] = {}
        self.order: list[str] = []
        self.sent: dict[str, list[str]] = {}
        self.closed: list[str] = []

    def add(self, ctx: _Context) -> None:
        self.contexts[ctx.context_id] = ctx
        self.order.append(ctx.context_id)
        self.sent[ctx.context_id] = []

    def send_text(self, context_id: str, text: str) -> None:
        self.sent[context_id].append(text)

    def flush_context(self, context_id: str) -> None:
        pass

    def close_context(self, context_id: str) -> None:
        self.closed.append(context_id)
        ctx = self.contexts[context_id]
        if ctx.waiter.done() or self.mode == "silent":
            return
        if self.mode == "fail_first" and self.order.index(context_id) == 0:
            ctx.waiter.set_exception(APIError("Inworld error: synthetic in-band failure"))
            return
        ctx.emitter.start_segment(segment_id=context_id)
        ctx.emitter.push(b"\x01\x00" * 2400)  # 0.1 s at 24 kHz
        ctx.emitter.flush()
        ctx.waiter.set_result(None)


class _FakePool:
    def __init__(self, connection: _FakeConnection, error: BaseException | None = None) -> None:
        self.connection = connection
        self.error = error
        self.count = 0

    async def acquire_context(self, emitter, opts, timeout):
        if self.error is not None:
            raise self.error
        self.count += 1
        context_id = f"ctx{self.count}"
        waiter = asyncio.get_running_loop().create_future()
        self.connection.add(_Context(context_id, emitter, waiter, opts.voice,
                                     opts.delivery_mode, opts.model))
        return context_id, waiter, self.connection


class _Refused(Exception):
    """What the no-network session raises: a test never reaches Inworld."""


class _NoNetworkSession:
    """Stands in for the aiohttp session of the REST path: records the request body, never
    connects."""

    def __init__(self, posts: list) -> None:
        self.posts = posts

    def post(self, url, **kwargs):
        self.posts.append({"url": url, "json": kwargs.get("json")})
        posts = self.posts

        class _Request:
            async def __aenter__(self):
                raise _Refused(f"no network in tests ({len(posts)})")

            async def __aexit__(self, *exc):
                return False

        return _Request()


@unittest.skipUnless(inworld is not None, "livekit-plugins-inworld is not installed (bare CI)")
class _SdkCase(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in VOICE_ENV:
            os.environ.pop(key, None)
        os.environ["R1_TTS_PROFILE"] = "inworld"
        os.environ["INWORLD_API_KEY"] = "test-key-not-real"
        os.environ["SARVAM_API_KEY"] = "test-key-not-real"
        self.tts = None
        self.streams: list = []

    async def asyncTearDown(self) -> None:
        for stream in self.streams:
            await stream.aclose()
        if self.tts is not None:
            await self.tts.aclose()

    def build(self, connection: _FakeConnection | None = None,
              error: BaseException | None = None):
        tokenizer = basic_tokenize.SentenceTokenizer(retain_format=True)
        self.tts = r1_inworld.build_inworld_tts(r1_tts.r1_voice_set(),
                                                 sentence_tokenizer=tokenizer)
        self.connection = connection or _FakeConnection()
        pool = _FakePool(self.connection, error)

        async def get_pool():
            return pool

        self.tts._get_pool = get_pool
        self.posts: list[dict] = []
        self.tts._ensure_session = lambda: _NoNetworkSession(self.posts)
        return self.tts

    async def speak(self, text: str, voice: str | None, *,
                    conn_options=None) -> tuple[object, list]:
        async def speech():
            if voice is not None:
                r1_tts.bind_voice(voice)  # what r1_session's tts_node does
            options = conn_options or APIConnectOptions(max_retry=0, timeout=5.0)
            stream = self.tts.stream(conn_options=options)
            self.streams.append(stream)
            stream.push_text(text)
            stream.end_input()
            return stream, [event async for event in stream]

        return await asyncio.create_task(speech())


class TestBuild(_SdkCase):
    async def test_the_session_tts_is_one_inworld_tts_with_the_interviewers_settings(self) -> None:
        tts = self.build()
        self.assertIsInstance(tts, inworld.TTS)
        self.assertEqual(type(tts).__name__, "R1InworldTTS")
        self.assertEqual(tts.model, "inworld-tts-2")
        self.assertEqual(tts.provider, "Inworld")
        self.assertEqual(tts._opts.voice, "Sarah")
        self.assertEqual(tts._opts.delivery_mode, "STABLE")
        self.assertEqual(tts._opts.language, "en-US")
        self.assertEqual(tts._opts.text_normalization, "ON")
        self.assertEqual(tts._opts.speaking_rate, 1.0)
        self.assertEqual(tts._opts.encoding, "PCM")
        self.assertEqual((tts.sample_rate, tts.num_channels), (24000, 1))
        self.assertTrue(tts.capabilities.streaming)
        # No timestamps: the SDK never builds a TTS-aligned transcript (it would carry the tag).
        self.assertFalse(tts.capabilities.aligned_transcript)
        self.assertNotIsInstance(tts._opts.timestamp_type, str)  # NOT_GIVEN: no timestamps
        self.assertIsInstance(tts._sentence_tokenizer, TaggingSentenceTokenizer)
        self.assertEqual(tts.r1_voice_set.profile, "inworld")
        self.assertIs(r1_inworld._classes()[0], type(tts))  # built once

    async def test_the_production_tokenizer_is_the_plugins_own_default(self) -> None:
        from livekit.agents.tokenize import blingfire

        self.tts = r1_inworld.build_inworld_tts(r1_tts.r1_voice_set())
        inner = self.tts._sentence_tokenizer.inner
        self.assertIsInstance(inner, blingfire.SentenceTokenizer)
        self.assertTrue(inner._config.retain_format)
        self.assertEqual(inner._config.min_sentence_len, 20)

    async def test_without_a_key_the_build_raises(self) -> None:
        os.environ.pop("INWORLD_API_KEY")
        with self.assertRaises(ValueError):
            r1_inworld.build_inworld_tts(r1_tts.r1_voice_set())

    async def test_a_sarvam_set_is_refused(self) -> None:
        with self.assertRaises(ValueError):
            r1_inworld.build_inworld_tts(r1_tts.v3duo_default_voice_set())

    async def test_the_line_tts_is_a_plain_plugin_tts_with_every_setting_explicit(self) -> None:
        settings = r1_tts.r1_voice_set().kwargs("learner")
        line = r1_inworld.build_line_tts(settings)
        try:
            self.assertIs(type(line), inworld.TTS)
            self.assertEqual(line._opts.model, "inworld-tts-2")
            self.assertEqual(line._opts.voice, "Zoe")
            self.assertEqual(line._opts.delivery_mode, "BALANCED")
            self.assertEqual(line._opts.language, "en-US")
            self.assertEqual(line._opts.text_normalization, "ON")
            self.assertEqual(line._opts.sample_rate, 24000)
            self.assertFalse(line.capabilities.aligned_transcript)
        finally:
            await line.aclose()


class TestBuildDispatchAndFallback(_SdkCase):
    async def test_the_inworld_profile_builds_the_inworld_tts(self) -> None:
        import r1_sarvam

        seen: list = []
        with mock.patch.object(r1_inworld, "default_sentence_tokenizer",
                               lambda: basic_tokenize.SentenceTokenizer(retain_format=True)):
            self.tts = r1_sarvam.build_r1_tts(r1_tts.r1_voice_set(), on_fallback=seen.append)
        self.assertEqual(type(self.tts).__name__, "R1InworldTTS")
        self.assertEqual(seen, [])

    async def test_no_key_falls_back_to_the_v3duo_voices_from_code_defaults(self) -> None:
        import r1_sarvam

        os.environ.pop("INWORLD_API_KEY")
        # Inworld overrides would be refused under v3duo; the fallback must not re-read them.
        os.environ["R1_TTS_INTERVIEWER_VOICE"] = "Zadia"
        os.environ["R1_TTS_LEARNER_VOICE"] = "Zadia"
        seen: list = []
        self.tts = r1_sarvam.build_r1_tts(r1_tts.r1_voice_set(), on_fallback=seen.append)
        self.assertEqual([type(exc) for exc in seen], [ValueError])
        self.assertEqual(type(self.tts).__name__, "R1SarvamTTS")
        self.assertIsInstance(self.tts, sarvam.TTS)
        voices = self.tts.r1_voice_set
        self.assertEqual(voices.profile, "v3duo")
        self.assertEqual(voices.notes, ())
        self.assertEqual((voices.speaker("interviewer"), voices.speaker("learner")),
                         ("simran", "ritu"))
        self.assertEqual(self.tts._opts.speaker, "simran")
        self.assertEqual(self.tts.model, "bulbul:v3")
        self.assertEqual(voices, r1_tts.v3duo_default_voice_set())

    async def test_a_missing_plugin_falls_back_too(self) -> None:
        import r1_sarvam

        boom = ModuleNotFoundError("No module named 'livekit.plugins.inworld'")
        seen: list = []
        with mock.patch.object(r1_inworld, "build_inworld_tts", side_effect=boom):
            self.tts = r1_sarvam.build_r1_tts(r1_tts.r1_voice_set(), on_fallback=seen.append)
        self.assertEqual(seen, [boom])
        self.assertEqual(self.tts.r1_voice_set.profile, "v3duo")

    async def test_when_both_fail_the_session_gets_the_plain_legacy_voice(self) -> None:
        import r1_sarvam

        first, second = RuntimeError("inworld"), RuntimeError("sarvam duo")

        def broken(_voice_set):
            raise second

        seen: list = []
        with mock.patch.object(r1_inworld, "build_inworld_tts", side_effect=first), \
                mock.patch.object(r1_sarvam, "_voiced_tts_class", lambda: broken):
            self.tts = r1_sarvam.build_r1_tts(r1_tts.r1_voice_set(), on_fallback=seen.append)
        self.assertEqual(seen, [first, second])
        self.assertIs(type(self.tts), sarvam.TTS)
        self.assertEqual(self.tts._opts.speaker, "simran")

    async def test_the_session_logs_the_fallback_and_what_it_really_speaks(self) -> None:
        import r1_sarvam
        import r1_session
        from tests.test_r1_core import capture_r1_logs

        os.environ.pop("INWORLD_API_KEY")
        with capture_r1_logs() as lines:
            self.tts = r1_session._build_session_tts(r1_sarvam.build_r1_tts)
        events = [(line.get("error_type"), line.get("error_category")) for line in lines]
        self.assertIn(("r1_tts_profile_fallback", "ValueError"), events)
        self.assertIn(("r1_tts_profile", "v3duo"), events)
        self.assertNotIn("r1_interviewer_voice_mismatch", [event for event, _ in events])

    async def test_the_session_logs_the_inworld_set_and_hooks_the_watchdog(self) -> None:
        import r1_session
        from tests.test_r1_core import capture_r1_logs

        def build(voice_set, on_fallback=None):
            return r1_inworld.build_inworld_tts(
                voice_set, sentence_tokenizer=basic_tokenize.SentenceTokenizer()
            )

        with capture_r1_logs() as lines:
            self.tts = r1_session._build_session_tts(build)
            self.tts._r1_report("first_audio_timeout")
        events = [(line.get("error_type"), line.get("error_category")) for line in lines]
        self.assertIn(("r1_tts_profile", "inworld"), events)
        self.assertIn(("r1_tts_first_audio_timeout", None), events)
        self.assertNotIn("r1_interviewer_voice_mismatch", [event for event, _ in events])
        profile = next(line for line in lines if line.get("error_type") == "r1_tts_profile")
        self.assertEqual(profile.get("model"), "inworld-tts-2")
        voices = {line["error_category"]: line.get("schema") for line in lines
                  if line.get("error_type") == "r1_tts_voice"}
        self.assertEqual(voices, {"interviewer": "Sarah", "learner": "Zoe"})


class TestStreams(_SdkCase):
    async def test_a_stream_speaks_its_bound_voice_with_its_tag_through_the_plugin(self) -> None:
        self.build()
        stream, frames = await self.speak("Hmm, okay then. Nine thousand [laugh] feels a lot.",
                                          "learner")
        self.assertTrue(frames)
        (ctx_id,) = self.connection.order
        ctx = self.connection.contexts[ctx_id]
        self.assertEqual((ctx.voice, ctx.delivery_mode, ctx.model),
                         ("Zoe", "BALANCED", "inworld-tts-2"))
        sent = self.connection.sent[ctx_id]
        self.assertTrue(sent[0].startswith(LEARNER_TAG + " Hmm"), sent)
        self.assertNotIn(LEARNER_TAG, sent)  # never a message of its own
        self.assertEqual("".join(sent).count("["), 1)
        self.assertEqual(
            "".join(sent).replace(LEARNER_TAG + " ", ""),
            "Hmm, okay then. Nine thousand laugh feels a lot.",
        )
        # The SDK's own record of the text (retry buffer, error text, trace) never has the tag.
        self.assertEqual(stream._pushed_text, "Hmm, okay then. Nine thousand [laugh] feels a lot.")
        self.assertNotIn("speak", "".join(str(item) for item in stream._input_buffer))
        # The instance's shared options are untouched.
        self.assertEqual((self.tts._opts.voice, self.tts._opts.delivery_mode), ("Sarah", "STABLE"))

    async def test_unbound_is_the_interviewer(self) -> None:
        self.build()
        await self.speak("Thank you, Asha. Let us begin.", None)
        (ctx_id,) = self.connection.order
        ctx = self.connection.contexts[ctx_id]
        self.assertEqual((ctx.voice, ctx.delivery_mode), ("Sarah", "STABLE"))
        self.assertTrue(self.connection.sent[ctx_id][0].startswith(INTERVIEWER_TAG + " Thank"))

    async def test_the_sdk_default_retries_are_shortened_and_chosen_options_are_kept(self) -> None:
        # R1 leaves the session's TTS options at the SDK default (3 retries, 2 s apart): with the
        # 7 s watchdog that is about 32 s of silence before the failure count moves.
        self.build()
        default = self.tts.stream()
        self.streams.append(default)
        self.assertEqual(
            (default._conn_options.max_retry, default._conn_options.retry_interval,
             default._conn_options.timeout),
            (r1_inworld.STREAM_MAX_RETRY, r1_inworld.STREAM_RETRY_INTERVAL_SEC,
             DEFAULT_API_CONNECT_OPTIONS.timeout),
        )
        self.assertEqual((r1_inworld.STREAM_MAX_RETRY, r1_inworld.STREAM_RETRY_INTERVAL_SEC),
                         (1, 0.5))
        chosen = APIConnectOptions(max_retry=2, retry_interval=0.25, timeout=4.0)
        kept = self.tts.stream(conn_options=chosen)
        self.streams.append(kept)
        self.assertIs(kept._conn_options, chosen)
        # The SDK's shared default object is never changed.
        self.assertEqual((DEFAULT_API_CONNECT_OPTIONS.max_retry,
                          DEFAULT_API_CONNECT_OPTIONS.retry_interval), (3, 2.0))

    async def test_two_speeches_in_flight_never_cross_voices_or_tags(self) -> None:
        self.build()
        gate = asyncio.Event()
        ready: list = []

        async def speech(voice: str, parts: tuple[str, str]):
            r1_tts.bind_voice(voice)
            out = []
            for part in parts:  # the early flush: two streams per reply
                stream = self.tts.stream(conn_options=APIConnectOptions(max_retry=0, timeout=5))
                self.streams.append(stream)
                ready.append(voice)
                if len(ready) == 2:
                    gate.set()
                await gate.wait()
                await asyncio.sleep(0)
                stream.push_text(part)
                stream.end_input()
                out.append([event async for event in stream])
            return out

        learner, interviewer = await asyncio.gather(
            asyncio.create_task(speech("learner", ("Hmm, okay.", " Why so much?"))),
            asyncio.create_task(speech("interviewer", ("Thank you.", " Let us pause here."))),
        )
        self.assertTrue(all(learner) and all(interviewer))
        by_voice: dict[str, list[str]] = {"Zoe": [], "Sarah": []}
        for ctx_id in self.connection.order:
            ctx = self.connection.contexts[ctx_id]
            first = self.connection.sent[ctx_id][0]
            tag = LEARNER_TAG if ctx.voice == "Zoe" else INTERVIEWER_TAG
            self.assertTrue(first.startswith(tag + " "), (ctx.voice, first))
            self.assertEqual(ctx.delivery_mode, "BALANCED" if ctx.voice == "Zoe" else "STABLE")
            by_voice[ctx.voice].append("".join(self.connection.sent[ctx_id]).replace(tag + " ", ""))
        self.assertEqual(sorted(by_voice["Zoe"]), sorted(["Hmm, okay.", "Why so much?"]))
        self.assertEqual(sorted(by_voice["Sarah"]), sorted(["Thank you.", "Let us pause here."]))
        self.assertEqual(len(self.connection.order), 4)  # one context per stream, each tagged

    async def test_a_retry_is_a_new_context_with_its_own_tag(self) -> None:
        self.build(_FakeConnection("fail_first"))
        errors: list = []
        self.tts.on("error", errors.append)
        _stream, frames = await self.speak(
            "Sure, tell me more.", "learner",
            conn_options=APIConnectOptions(max_retry=1, retry_interval=0.0, timeout=5.0),
        )
        self.assertTrue(frames)
        self.assertEqual(len(self.connection.order), 2)
        for ctx_id in self.connection.order:
            sent = self.connection.sent[ctx_id]
            self.assertEqual(sent, [LEARNER_TAG + " Sure, tell me more."])
        self.assertEqual([error.recoverable for error in errors], [True])

    async def test_a_style_of_none_sends_no_tag(self) -> None:
        os.environ["R1_INWORLD_LEARNER_STYLE"] = "none"
        self.build()
        await self.speak("Okay [fine].", "learner")
        (ctx_id,) = self.connection.order
        self.assertEqual(self.connection.sent[ctx_id], ["Okay fine."])

    async def test_synthesize_sends_the_prepared_text_in_the_bound_voice(self) -> None:
        self.build()

        errors: list = []
        self.tts.on("error", errors.append)

        async def call():
            r1_tts.bind_voice("learner")
            return self.tts.synthesize("Hi *there*.",
                                       conn_options=APIConnectOptions(max_retry=0, timeout=5.0))

        chunked = await asyncio.create_task(call())
        try:
            self.assertEqual(chunked._opts.voice, "Zoe")
            self.assertEqual(chunked._opts.delivery_mode, "BALANCED")
            self.assertEqual(chunked.input_text, LEARNER_TAG + " Hi there.")
            self.assertEqual(self.tts._opts.voice, "Sarah")
            with self.assertRaises(APIError):
                await chunked.collect()
        finally:
            await chunked.aclose()
        # The request the plugin would have sent (the no-network session refused it).
        (post,) = self.posts
        self.assertTrue(post["url"].endswith("/tts/v1/voice:stream"))
        body = post["json"]
        self.assertEqual(body["text"], LEARNER_TAG + " Hi there.")
        self.assertEqual((body["voiceId"], body["modelId"], body["deliveryMode"]),
                         ("Zoe", "inworld-tts-2", "BALANCED"))
        self.assertNotIn("timestampType", body)
        self.assertEqual(len(errors), 1)


class TestFailures(_SdkCase):
    async def test_no_audio_after_the_first_text_is_a_timeout_that_is_retried_and_reported(
        self,
    ) -> None:
        self.build(_FakeConnection("silent"))
        self.tts._r1_first_audio_timeout = 0.05
        reported: list[str] = []
        self.tts.r1_listen(reported.append)
        errors: list = []
        self.tts.on("error", errors.append)
        with self.assertRaises(APITimeoutError):
            await self.speak("Hello there, how are you?", None,
                             conn_options=APIConnectOptions(max_retry=1, retry_interval=0.0,
                                                            timeout=5.0))
        self.assertEqual(reported, ["first_audio_timeout", "first_audio_timeout"])
        self.assertEqual([error.recoverable for error in errors], [True, False])
        self.assertIsInstance(errors[-1].error, APITimeoutError)
        # Each attempt's context was closed when the attempt was given up.
        self.assertEqual(len(self.connection.order), 2)
        for ctx_id in self.connection.order:
            self.assertIn(ctx_id, self.connection.closed)

    async def test_a_refused_handshake_is_a_status_error_r1_can_classify(self) -> None:
        import r1_linecache

        refused = aiohttp.WSServerHandshakeError(
            request_info=mock.Mock(real_url="wss://example.invalid"), history=(), status=401,
            message="Invalid response status",
        )
        self.build(error=refused)
        errors: list = []
        self.tts.on("error", errors.append)
        with self.assertRaises(APIStatusError) as raised:
            await self.speak("Hello there.", None)
        self.assertEqual(raised.exception.status_code, 401)
        self.assertFalse(raised.exception.retryable)
        self.assertEqual(len(errors), 1)
        self.assertFalse(errors[0].recoverable)
        self.assertEqual(r1_linecache.status_of(errors[0].error), 401)

    async def test_any_other_setup_failure_is_a_retryable_connection_error(self) -> None:
        self.build(error=OSError("dns failure"))
        errors: list = []
        self.tts.on("error", errors.append)
        with self.assertRaises(APIConnectionError):
            await self.speak("Hello there.", None,
                             conn_options=APIConnectOptions(max_retry=1, retry_interval=0.0,
                                                            timeout=5.0))
        self.assertEqual([error.recoverable for error in errors], [True, False])

    async def test_closing_a_stream_mid_speech_closes_its_context(self) -> None:
        self.build(_FakeConnection("silent"))

        async def speech():
            r1_tts.bind_voice("learner")
            stream = self.tts.stream(conn_options=APIConnectOptions(max_retry=0, timeout=5.0))
            stream.push_text("A long answer that is cut off by a barge in.")
            stream.end_input()
            for _ in range(50):
                await asyncio.sleep(0.01)
                if self.connection.order and self.connection.sent[self.connection.order[0]]:
                    break
            await stream.aclose()  # what a barge-in does
            return stream

        stream = await asyncio.create_task(speech())
        (ctx_id,) = self.connection.order
        self.assertIn(ctx_id, self.connection.closed)
        self.assertTrue(stream._task.done())



class TestSmokeToolPure(unittest.TestCase):
    """``tools/r1_inworld_smoke.py``: the parts that need neither the SDK nor a key."""

    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in VOICE_ENV:
            os.environ.pop(key, None)
        from tools import r1_inworld_smoke

        self.smoke = r1_inworld_smoke

    def test_the_key_is_never_printed(self) -> None:
        self.assertEqual(self.smoke.redact("Basic abc123 failed", "abc123"), "Basic *** failed")
        os.environ["INWORLD_API_KEY"] = "fixture-value-x"
        self.assertEqual(self.smoke.redact(ValueError("bad fixture-value-x")), "bad ***")

    def test_no_key_is_a_usage_error_before_any_network(self) -> None:
        with mock.patch("sys.stdout"):
            self.assertEqual(self.smoke.main(["--out", "unused"]), 2)

    def test_arguments(self) -> None:
        args = self.smoke.parse_args(["--out", "x", "--voices", "Sarah, Zadia,", "--tokenizer",
                                      "basic"])
        self.assertEqual(args.voice_ids, ["Sarah", "Zadia"])
        self.assertEqual(args.tokenizer, "basic")
        self.assertTrue(self.smoke.parse_args(["--list-voices"]).list_voices)
        with mock.patch("sys.stderr"), self.assertRaises(SystemExit):
            self.smoke.parse_args([])

    def test_the_styles_go_through_the_workers_own_validation(self) -> None:
        args = self.smoke.parse_args(["--out", "x", "--style-learner", "laugh",
                                      "--delivery-mode", "creative"])
        voices = self.smoke.voice_set_for(args)
        self.assertEqual(voices.profile, "inworld")
        self.assertEqual(voices.notes, ("learner_style_rejected",))
        self.assertEqual(voices.kwargs("learner")["delivery_mode"], "CREATIVE")

    def test_the_sample_lines_cover_the_risky_shapes(self) -> None:
        text = " ".join("".join(parts) for _label, parts in self.smoke.SAMPLE_LINES)
        for shape in ("$9,000", "$500/$1000", "24/7", "9/10", "IK", "EMI", "LinkedIn", "RAHUL"):
            self.assertIn(shape, text)
        self.assertTrue(any(len("".join(parts)) > 120 for _l, parts in self.smoke.SAMPLE_LINES))
        self.assertIn(("bracket_stream", ("[tag] ", "Hi, I'm Lexy. ",
                                          "Let's begin with your background.")),
                      self.smoke.SAMPLE_LINES)
        labels = [label for label, _parts in self.smoke.SAMPLE_LINES]
        self.assertEqual(len(labels), len(set(labels)))

    def test_cold_and_warm_are_reported_apart(self) -> None:
        lines = self.smoke.summarise([("a", 0.9), ("b", 0.2), ("c", 0.4), ("d", 0.3)])
        self.assertIn("cold (first connection): 900 ms", lines)
        self.assertIn("warm median over 3: 300 ms", lines)
        self.assertEqual(self.smoke.summarise([]), [])


class TestSmokeToolOffline(_SdkCase):
    """The whole tool run against the fake connection: the real TTS, the real early flush."""

    async def test_the_tool_runs_end_to_end_without_the_network(self) -> None:
        import tempfile

        from tools import r1_inworld_smoke as smoke

        connections: list[_FakeConnection] = []
        original = r1_inworld.build_inworld_tts

        def offline_build(voice_set, *, sentence_tokenizer=None, http_session=None):
            self.assertIsNotNone(http_session)  # the tool owns its session (M11)
            tts = original(voice_set, sentence_tokenizer=sentence_tokenizer)
            connection = _FakeConnection()
            connections.append(connection)
            pool = _FakePool(connection)

            async def get_pool():
                return pool

            tts._get_pool = get_pool
            tts._ensure_session = lambda: _NoNetworkSession([])
            return tts

        frame = mock.Mock(data=memoryview(bytearray(b"\x01\x00" * 2400)).cast("h"),
                          sample_rate=24000, num_channels=1)
        line_texts: list[str] = []

        class FakeLineTts:
            def synthesize(self, text, **kwargs):
                line_texts.append(text)
                stream = mock.Mock()
                stream.collect = mock.AsyncMock(return_value=frame)
                stream.aclose = mock.AsyncMock()
                return stream

            async def aclose(self):
                pass

        with tempfile.TemporaryDirectory() as folder, \
                mock.patch.object(r1_inworld, "build_inworld_tts", offline_build), \
                mock.patch.object(r1_inworld, "build_line_tts",
                                  lambda settings, http_session=None: FakeLineTts()), \
                mock.patch("builtins.print"):
            args = smoke.parse_args(["--out", folder, "--voices", "Zadia", "--tokenizer", "basic"])
            code = await smoke.run(args)
            written = sorted(path.name for path in Path(folder).iterdir())
        self.assertEqual(code, 0)
        self.assertIn("session_learner_bracket_stream.wav", written)
        self.assertIn("audition_Zadia_interviewer.wav", written)
        self.assertIn("cache_learner.wav", written)
        self.assertEqual(len(written), 2 * len(smoke.SAMPLE_LINES) + 2 + 2)
        main = connections[0]
        for ctx_id in main.order:
            sent = main.sent[ctx_id]
            if not sent:
                continue
            tag = LEARNER_TAG if main.contexts[ctx_id].voice == "Zoe" else INTERVIEWER_TAG
            self.assertTrue(sent[0].startswith(tag + " "), sent)
            joined = "".join(sent)
            self.assertEqual(joined.count("["), 1, joined)  # the model's "[tag] " became words
        audition = connections[1]
        self.assertEqual({ctx.voice for ctx in audition.contexts.values()}, {"Zadia"})
        self.assertEqual(line_texts, [INTERVIEWER_TAG + " " + smoke.CACHE_LINE,
                                      LEARNER_TAG + " " + smoke.CACHE_LINE])


if __name__ == "__main__":
    unittest.main()
