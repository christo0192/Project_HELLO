"""R1's Inworld TTS-2 voice (owner decision 2026-12-13): one TTS, a voice and a style per stream.

``R1_TTS_PROFILE=inworld`` (``r1_tts.inworld_voice_set``) makes R1 speak with Inworld TTS-2;
speech recognition stays on Sarvam and the phone lane never imports this module.  The transport
is the pinned plugin (livekit-plugins-inworld 1.6.4), unchanged.  What is added, and why, from
the installed plugin source (pinned by ``test_r1_sdk_contract``):

* A voice and a delivery mode per STREAM on ONE TTS instance (``R1InworldTTS``), the same
  pattern as ``r1_sarvam.R1SarvamTTS``: ``SynthesizeStream.__init__`` and ``ChunkedStream.__init__``
  both copy the options (``self._opts = replace(tts._opts)``), and the WebSocket ``create``
  packet and the REST body read ``voiceId`` and ``deliveryMode`` from that copy.  The stream's
  main task is created in the SDK base ``__init__`` and cannot run before the synchronous
  assignments that follow, so it is race-free, and the instance's shared options are never
  changed.  One instance keeps the SDK's ``error`` and ``metrics_collected`` events on the
  session's own TTS, where R1's provider-error handling listens.
* A steering tag per Inworld CONTEXT.  ``inworld-tts-2`` follows a bracketed instruction
  (``[speak in a warm ...] Hello.``) until the context ends, and each ``stream()`` is one context
  (a reply is up to two: ``r1_tts.flush_tts``), so the role's style is put in front of the first
  non-blank sentence of EVERY context.  It is added at the plugin's sentence-tokenizer OUTPUT
  (``TaggingSentenceTokenizer``), never through ``push_text``: text pushed into the stream lands
  in the SDK's ``_pushed_text``, its retry buffer, its "no audio frames were pushed for text"
  error and the trace's input-text attribute, and a tag pushed as its own token would be a
  segment with nothing to speak.  The transcript, the output guard and the judge see the text
  before the TTS stream, so they never see a tag.  ``timestamp_type`` is never passed, so the
  SDK never uses a TTS-aligned transcript either.
* Text made safe for Inworld markup, at the same place and only for what goes to Inworld
  (``sanitize``): ``[ ] < > *`` are deleted (any bracketed text is an instruction or a sound,
  ``*x*`` is emphasis, ``<break/>`` is a pause, and unfinished markup fails the request), and a
  ``/`` becomes a space unless both its neighbours are digits (a slash-wrapped word is read as
  IPA; ``24/7`` and ``9/10`` stay).  Capitals stay as they are.  A token over
  ``MAX_TOKEN_CHARS`` is split at its last space: the plugin cuts every token into 1000-character
  slices mid-word.
* Setup failures become API errors (``R1InworldStream._run``): the plugin acquires its socket
  context OUTSIDE its own try block, so a refused handshake (``aiohttp.WSServerHandshakeError``,
  a bad or expired key) or a DNS failure would escape as a plain exception, which the SDK neither
  retries nor reports, and R1's 401/402 abort and failure count would never fire.  An
  ``aiohttp.ClientResponseError`` becomes ``APIStatusError`` with its status, a timeout
  ``APITimeoutError``, anything else ``APIConnectionError``; cancellation passes through.
* A first-audio watchdog in the same place: a server error without a context id (the documented
  shape of the concurrency-limit error) is only logged by the plugin, and the stream then waits
  ``conn_options.timeout + 60`` seconds.  If no audio has come ``FIRST_AUDIO_TIMEOUT_SEC`` after
  the first text was sent, the attempt is cancelled (which closes its context) and
  ``APITimeoutError`` is raised, so the SDK retries and reports it.  It is reported once per
  occurrence as ``first_audio_timeout`` through ``R1InworldTTS.r1_listen`` (``r1_session`` logs
  it as ``r1_tts_first_audio_timeout``); this module logs nothing.

Error classification (operator note): Inworld errors INSIDE a stream carry no HTTP status (the
plugin raises a bare ``APIError``), so R1's 401/402 abort and 429 counter work for handshake and
REST errors only; a quota error inside a stream falls to the 3-failure abort.  A REST error body
carries the gRPC code as ``status_code`` (for example 8 = resource exhausted), not an HTTP one.

The line cache does not use the session's instance: ``r1_linecache.InworldSynthesizer`` owns a
plain plugin TTS per voice (``build_line_tts``) and sends ``prepare(text, settings)``, the same
tag and sanitising as the stream path.

Stdlib and ``r1_tts`` only at import time; the SDK and the plugin are imported inside functions,
so bare CI can import this module.
"""
from __future__ import annotations

import asyncio
import contextlib
import contextvars
import dataclasses
import functools
from types import SimpleNamespace
from typing import Any, AsyncIterator, Callable, Mapping

from r1_tts import INTERVIEWER, R1VoiceSet, current_voice

# The plugin slices each token at 1000 characters, mid-word; R1 keeps every token it sends under
# this (the style tag included), cutting at a space.
MAX_TOKEN_CHARS = 900
# No audio this long after the first text was sent: the attempt is given up and retried.  The
# plugin always sends ``autoMode: true``, whose default strategy schedules each segment as it
# arrives (the buffer-delay field is ignored in auto mode), and the model's first byte is about
# 100-300 ms, so 7 s is well past a healthy start.  The clock starts only when the first tagged
# token is handed to the plugin's send task, which is after its socket context was acquired.
FIRST_AUDIO_TIMEOUT_SEC = 7.0
# R1 leaves the session's TTS options at the SDK default (3 retries, 2 s apart).  With the
# watchdog that is four silent 7 s attempts, about 32 s, before R1's failure count moves; one
# quick retry bounds a silent start at about 15 s.  Used only when the caller passed the SDK
# default: options a caller chose are kept.
STREAM_MAX_RETRY = 1
STREAM_RETRY_INTERVAL_SEC = 0.5
EVENT_FIRST_AUDIO_TIMEOUT = "first_audio_timeout"

_DELETED = str.maketrans("", "", "[]<>*")
_DIGITS = frozenset("0123456789")


def sanitize(text: str) -> str:
    """``text`` made safe for Inworld markup (see the module docstring); nothing else changes."""
    text = text.translate(_DELETED)
    if "/" not in text:
        return text
    out = []
    last = len(text) - 1
    for index, ch in enumerate(text):
        if ch == "/" and not (
            0 < index < last and text[index - 1] in _DIGITS and text[index + 1] in _DIGITS
        ):
            out.append(" ")
        else:
            out.append(ch)
    return "".join(out)


def style_tag(style: Any) -> str:
    """The bracketed steering tag for ``style`` (validated lowercase words), or "" for none."""
    return f"[{style}]" if isinstance(style, str) and style else ""


def split_long(text: str, first_limit: int = MAX_TOKEN_CHARS,
               limit: int = MAX_TOKEN_CHARS) -> list[str]:
    """``text`` cut into pieces of at most ``first_limit`` (the first) and ``limit`` characters,
    each cut just after the last space that fits (a hard cut only where a piece has no space).
    The pieces concatenate back to ``text``."""
    pieces: list[str] = []
    rest = text
    size = max(1, first_limit)
    while len(rest) > size:
        cut = rest.rfind(" ", 0, size)
        cut = size if cut <= 0 else cut + 1
        pieces.append(rest[:cut])
        rest = rest[cut:]
        size = max(1, limit)
    pieces.append(rest)
    return pieces


def _tagged(token: str, tag: str) -> list[str]:
    """The first non-blank token of a context: the tag, a space, then the token's text."""
    if not tag:
        return split_long(token)
    head = tag + " "
    pieces = split_long(token.lstrip(), first_limit=MAX_TOKEN_CHARS - len(head))
    pieces[0] = head + pieces[0]
    return pieces


def prepare(text: str, settings: Mapping[str, Any]) -> str:
    """The whole text of one context as Inworld receives it: sanitised, with the role's tag in
    front when there is anything to speak.  Used for ``synthesize()`` and the line cache (REST,
    one request = one context)."""
    clean = sanitize(text)
    tag = style_tag(settings.get("style"))
    if not tag or not clean.strip():
        return clean
    return f"{tag} {clean.lstrip()}"


# ------------------------------------------------------------------- the tokenizer wrapper


@dataclasses.dataclass
class _Attempt:
    """One run of a stream (the SDK retries a stream by running it again): its tag, and the two
    moments the watchdog waits for.  Created inside ``R1InworldStream._run``."""

    tag: str
    sent: asyncio.Event = dataclasses.field(default_factory=asyncio.Event)
    audio: asyncio.Event = dataclasses.field(default_factory=asyncio.Event)


# Set by ``R1InworldStream._run`` in the context of the plugin's own ``_run`` task, which is where
# the plugin opens its tokenizer stream, so the tag is decided once per attempt by the same choice
# that set the stream's voice.  A stream opened anywhere else gets no tag (text still sanitised).
_ATTEMPT: contextvars.ContextVar[_Attempt | None] = contextvars.ContextVar(
    "r1_inworld_attempt", default=None
)


def _with_token(event: Any, token: str) -> Any:
    if dataclasses.is_dataclass(event) and not isinstance(event, type):
        return dataclasses.replace(event, token=token)
    return SimpleNamespace(token=token, segment_id=getattr(event, "segment_id", ""))


class TaggingSentenceStream:
    """A sentence stream that passes input through unchanged and rewrites each output token.

    ``push_text``, ``flush``, ``end_input`` and ``aclose`` go to the wrapped stream as they are.
    Each token that comes out is sanitised; one that is then empty is dropped; the tag goes in
    front of the first non-blank token only (never as a token of its own, never before any text
    exists); a token too long for one message is split at a space.  ``on_sent`` is called once,
    just before that first tagged token is handed to the plugin (which sends it at once).
    """

    def __init__(self, inner: Any, tag: str = "",
                 on_sent: Callable[[], None] | None = None) -> None:
        self._inner = inner
        self._tag = tag
        self._on_sent = on_sent
        self._started = False

    def push_text(self, text: str) -> None:
        self._inner.push_text(text)

    def flush(self) -> None:
        self._inner.flush()

    def end_input(self) -> None:
        self._inner.end_input()

    async def aclose(self) -> None:
        await self._inner.aclose()

    @property
    def closed(self) -> bool:
        return bool(getattr(self._inner, "closed", False))

    def __aiter__(self) -> AsyncIterator[Any]:
        return self._events()

    async def _events(self) -> AsyncIterator[Any]:
        async for event in self._inner:
            clean = sanitize(str(getattr(event, "token", "") or ""))
            if not clean:
                continue
            if self._started or not clean.strip():
                pieces = split_long(clean)
            else:
                self._started = True
                pieces = _tagged(clean, self._tag)
                if self._on_sent is not None:
                    with contextlib.suppress(Exception):
                        self._on_sent()
            for piece in pieces:
                if piece:
                    yield _with_token(event, piece)


class TaggingSentenceTokenizer:
    """Wraps the plugin's sentence tokenizer (blingfire, ``retain_format=True``, the plugin's own
    default) so every stream it opens is a ``TaggingSentenceStream``.

    The plugin only calls ``stream()`` and uses the stream's ``push_text``, ``flush``,
    ``end_input``, ``aclose`` and async iteration (``ev.token``), all provided here.
    """

    def __init__(self, inner: Any) -> None:
        self._inner = inner

    @property
    def inner(self) -> Any:
        return self._inner

    def tokenize(self, text: str, *, language: str | None = None) -> list[str]:
        return [sanitize(token) for token in self._inner.tokenize(text, language=language)]

    def stream(self, *, language: str | None = None) -> TaggingSentenceStream:
        attempt = _ATTEMPT.get()
        return TaggingSentenceStream(
            self._inner.stream(language=language),
            tag=attempt.tag if attempt is not None else "",
            on_sent=attempt.sent.set if attempt is not None else None,
        )


class _AudioWatch:
    """The attempt's audio emitter, seen by the plugin only: notes the first audio pushed."""

    def __init__(self, emitter: Any, attempt: _Attempt) -> None:
        self._emitter = emitter
        self._attempt = attempt

    def push(self, data: bytes) -> None:
        if data:
            self._attempt.audio.set()
        self._emitter.push(data)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._emitter, name)


# ------------------------------------------------------------------------------ the TTS


def default_sentence_tokenizer() -> Any:
    """The plugin's own default tokenizer: blingfire sentences with ``retain_format=True``."""
    from livekit.agents.tokenize import blingfire

    return blingfire.SentenceTokenizer(retain_format=True)


def plugin_kwargs(settings: Mapping[str, Any]) -> dict[str, Any]:
    """The plugin ``TTS`` keyword arguments for one Inworld voice's settings.

    Never ``timestamp_type`` (an aligned transcript would carry the tag), never ``temperature``
    (ignored by tts-2; ``delivery_mode`` is its control), the plugin's PCM encoding.
    """
    return {
        "model": settings["model"],
        "voice": settings["voice"],
        "delivery_mode": settings["delivery_mode"],
        "speaking_rate": settings["speaking_rate"],
        "sample_rate": settings["sample_rate"],
        "language": settings["language"],
        "text_normalization": settings["text_normalization"],
    }


@functools.lru_cache(maxsize=1)
def _classes() -> tuple[type, type]:
    """``(R1InworldTTS, R1InworldStream)``, built once on first use (the plugin is imported here).

    They subclass the plugin module's own classes (``livekit.plugins.inworld.tts``), so a test that
    patches the package attribute ``inworld.TTS`` never becomes their base.
    """
    import aiohttp
    from livekit.agents import (
        DEFAULT_API_CONNECT_OPTIONS,
        APIConnectionError,
        APIConnectOptions,
        APIError,
        APIStatusError,
        APITimeoutError,
    )
    from livekit.plugins.inworld.tts import TTS as PluginTTS
    from livekit.plugins.inworld.tts import ChunkedStream as PluginChunkedStream
    from livekit.plugins.inworld.tts import SynthesizeStream as PluginStream

    async def _stop(task: asyncio.Task[Any]) -> None:
        """Cancel ``task`` and wait for it (the plugin then closes its context)."""
        if not task.done():
            task.cancel()
        await asyncio.wait({task})
        if not task.cancelled():
            task.exception()  # retrieved: superseded by what the caller raises

    class R1InworldStream(PluginStream):  # type: ignore[misc, valid-type]
        """One Inworld context per attempt, with its role's tag, typed errors and a watchdog."""

        _r1_tag = ""

        async def _run(self, output_emitter: Any) -> None:
            attempt = _Attempt(self._r1_tag)
            scope = _ATTEMPT.set(attempt)
            try:
                inner = asyncio.create_task(
                    PluginStream._run(self, _AudioWatch(output_emitter, attempt))
                )
            finally:
                _ATTEMPT.reset(scope)
            try:
                await self._r1_watch(inner, attempt)
            except BaseException:  # cancelled (a barge-in), or the watchdog fired
                await _stop(inner)
                raise
            try:
                await inner
            except (asyncio.CancelledError, APIError):
                raise
            except asyncio.TimeoutError as exc:
                raise APITimeoutError() from exc
            except aiohttp.ClientResponseError as exc:
                raise APIStatusError(
                    message=str(exc.message or "Inworld request refused"),
                    status_code=int(exc.status),
                    request_id=None,
                    body=None,
                ) from exc
            except Exception as exc:  # noqa: BLE001 - every setup failure is a typed API error
                raise APIConnectionError() from exc

        async def _r1_watch(self, inner: asyncio.Task[Any], attempt: _Attempt) -> None:
            """Return when ``inner`` is done or audio has started; raise on a silent start."""
            sent = asyncio.ensure_future(attempt.sent.wait())
            audio = asyncio.ensure_future(attempt.audio.wait())
            try:
                await asyncio.wait({inner, sent}, return_when=asyncio.FIRST_COMPLETED)
                if inner.done():
                    return
                done, _pending = await asyncio.wait(
                    {inner, audio},
                    timeout=self._tts._r1_first_audio_timeout,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if done:
                    return
                await _stop(inner)  # the plugin closes the context on cancel
                self._tts._r1_report(EVENT_FIRST_AUDIO_TIMEOUT)
                raise APITimeoutError("no audio from Inworld after the first text was sent")
            finally:
                sent.cancel()
                audio.cancel()

    class R1InworldTTS(PluginTTS):  # type: ignore[misc, valid-type]
        """One Inworld TTS that speaks each stream in the voice and style bound to its speech."""

        def __init__(
            self,
            voice_set: R1VoiceSet,
            *,
            sentence_tokenizer: Any = None,
            http_session: Any = None,
        ) -> None:
            if not voice_set.is_inworld:
                raise ValueError("R1InworldTTS needs the Inworld voice set")
            inner = (
                sentence_tokenizer if sentence_tokenizer is not None
                else default_sentence_tokenizer()
            )
            # The interviewer's settings; INWORLD_API_KEY is read by the plugin (ValueError when
            # it is missing, which is the build fallback's trigger).
            super().__init__(
                **plugin_kwargs(voice_set.kwargs(INTERVIEWER)),
                tokenizer=TaggingSentenceTokenizer(inner),
                http_session=http_session,
            )
            self.r1_voice_set = voice_set
            self._r1_listener: Callable[[str], None] | None = None
            self._r1_first_audio_timeout = FIRST_AUDIO_TIMEOUT_SEC

        def r1_listen(self, listener: Callable[[str], None] | None) -> None:
            """Report this TTS's own events (``first_audio_timeout``) to ``listener``."""
            self._r1_listener = listener

        def _r1_report(self, kind: str) -> None:
            listener = self._r1_listener
            if listener is None:
                return
            with contextlib.suppress(Exception):
                listener(kind)

        def _r1_settings(self) -> dict[str, Any]:
            return self.r1_voice_set.kwargs(current_voice() or INTERVIEWER)

        def stream(self, *, conn_options: Any = DEFAULT_API_CONNECT_OPTIONS) -> Any:
            settings = self._r1_settings()
            if conn_options == DEFAULT_API_CONNECT_OPTIONS:
                conn_options = APIConnectOptions(
                    max_retry=STREAM_MAX_RETRY,
                    retry_interval=STREAM_RETRY_INTERVAL_SEC,
                    timeout=DEFAULT_API_CONNECT_OPTIONS.timeout,
                )
            stream = R1InworldStream(tts=self, conn_options=conn_options)
            self._streams.add(stream)  # what the plugin's stream() does (aclose closes it)
            # The stream's own copy of the options: the instance's are never touched.
            stream._opts.voice = settings["voice"]
            stream._opts.delivery_mode = settings["delivery_mode"]
            stream._r1_tag = style_tag(settings.get("style"))
            return stream

        def synthesize(
            self, text: str, *, conn_options: Any = DEFAULT_API_CONNECT_OPTIONS
        ) -> Any:
            settings = self._r1_settings()
            stream = PluginChunkedStream(
                tts=self, input_text=prepare(text, settings), conn_options=conn_options
            )
            stream._opts.voice = settings["voice"]
            stream._opts.delivery_mode = settings["delivery_mode"]
            return stream

    R1InworldTTS.__qualname__ = "R1InworldTTS"
    R1InworldStream.__qualname__ = "R1InworldStream"
    return R1InworldTTS, R1InworldStream


def build_inworld_tts(
    voice_set: R1VoiceSet, *, sentence_tokenizer: Any = None, http_session: Any = None
) -> Any:
    """The session's ``R1InworldTTS`` for ``voice_set`` (raises when it cannot be built)."""
    tts_class, _stream_class = _classes()
    return tts_class(voice_set, sentence_tokenizer=sentence_tokenizer, http_session=http_session)


def build_line_tts(settings: Mapping[str, Any], *, http_session: Any = None) -> Any:
    """A plain plugin TTS for ONE voice of the line cache (never the session's instance)."""
    from livekit.plugins.inworld.tts import TTS as PluginTTS

    return PluginTTS(**plugin_kwargs(settings), http_session=http_session)
