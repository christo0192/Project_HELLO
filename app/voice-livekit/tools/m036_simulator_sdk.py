"""In-memory audio-side seams for the REAL livekit-agents 1.6.4 AgentSession.

Test-only. Never imported by a production worker. This is the seam S17 (the
audio rig) reuses: the simulator replaces ONLY the acoustic edges of the phone
session (VAD, STT, TTS, room audio output); the SDK's own turn handling,
interruption, speech scheduling, playout accounting and every production event
handler run unmodified on top of them.

Substituted and therefore never evidence:
- ``ScriptedVAD``/``ScriptedSTT``: candidate speech arrives as scripted VAD
  boundaries plus STT interim/final events. No acoustic recognition, noise,
  Sarvam latency or v3/v4 STT behaviour is measured.
- ``MemoryTTS``: silent PCM whose duration is proportional to the words, at a
  configurable playout speed. No Bulbul voice, prosody, codec or clipping.
- ``MemoryAudioOutput``: paced playout with real ``playback_started`` /
  ``playback_finished(interrupted=...)`` callbacks into the SDK. No SIP/handset.
"""
from __future__ import annotations

import asyncio
import time
from typing import Any

#: Words per second used to give silent audio a speech-like duration.
SPEECH_WORDS_PER_SEC = 2.6
SAMPLE_RATE = 24000


def _sdk():
    from livekit import rtc
    from livekit.agents import stt, tts, vad, utils
    from livekit.agents.voice import io
    return rtc, stt, tts, vad, utils, io


_ITEM_CLOCK = {"depth": 0, "last": 0.0, "saved": {}}
#: Step between two chat items stamped in the same host clock tick.
ITEM_CLOCK_STEP_SEC = 1e-5


def _strict_item_stamp() -> float:
    now = time.time()
    if now <= _ITEM_CLOCK["last"]:
        now = _ITEM_CLOCK["last"] + ITEM_CLOCK_STEP_SEC
    _ITEM_CLOCK["last"] = now
    return now


class strict_chat_item_clock:  # noqa: N801 - used as a context manager
    """Stamp SDK chat items (``created_at``) strictly increasing.

    On livekit-agents 1.6.4 the candidate's ``ChatMessage`` is created before
    the user-turn hook adds its per-turn instruction, and
    ``ChatContext.insert`` places the message after the last item whose
    ``created_at`` is <= its own. On Linux (Fly, CI) the instruction's stamp
    is always later, so the instruction is sent LAST. On a Windows host
    ``time.time()`` ticks every 15.6 ms: the two stamps tie and the line lands
    after the instruction, an order production never sends (about 40% of the
    115-call replay's speaker requests). The default factory is bound at
    import (``Field(default_factory=time.time)``), so patching ``time.time``
    cannot fix it; this swaps the factory on every chat item model and
    restores the SDK's own on the last exit (re-entrant: concurrent calls in
    one process share it). Simulator only; never imported by a worker.
    """

    def __enter__(self):
        import pydantic
        from livekit.agents.llm import chat_context as cc
        if _ITEM_CLOCK["depth"] == 0:
            saved = {}
            for model in vars(cc).values():
                if (isinstance(model, type) and issubclass(model, pydantic.BaseModel)
                        and "created_at" in model.model_fields):
                    saved[model] = model.model_fields["created_at"].default_factory
                    model.model_fields["created_at"].default_factory = _strict_item_stamp
                    model.model_rebuild(force=True)
            if not saved:
                raise RuntimeError("no SDK chat item model with created_at: the clock fix cannot apply")
            _ITEM_CLOCK["saved"] = saved
        _ITEM_CLOCK["depth"] += 1
        return self

    def __exit__(self, *exc):
        _ITEM_CLOCK["depth"] -= 1
        if _ITEM_CLOCK["depth"] == 0:
            for model, factory in _ITEM_CLOCK["saved"].items():
                model.model_fields["created_at"].default_factory = factory
                model.model_rebuild(force=True)
            _ITEM_CLOCK["saved"] = {}
        return False


def speech_seconds(text: str) -> float:
    words = max(1, len((text or "").split()))
    return words / SPEECH_WORDS_PER_SEC


class CandidateChannel:
    """One candidate 'microphone': fans scripted events out to live streams."""

    def __init__(self, *, speed: float = 1.0) -> None:
        if not 0.5 <= speed <= 200:
            raise ValueError("playout speed out of range")
        self.speed = speed
        self.vad_streams: list[Any] = []
        self.stt_streams: list[Any] = []
        self.events: list[dict] = []
        self.speaking = False

    def _vad_event(self, kind: str, *, speech: float = 0.0, silence: float = 0.0) -> None:
        _, _, _, vad, _, _ = _sdk()
        etype = {"start": vad.VADEventType.START_OF_SPEECH, "end": vad.VADEventType.END_OF_SPEECH,
                 "inference": vad.VADEventType.INFERENCE_DONE}[kind]
        event = vad.VADEvent(type=etype, samples_index=0, timestamp=time.time(),
                             speech_duration=speech, silence_duration=silence,
                             probability=1.0 if kind != "end" else 0.0,
                             speaking=kind != "end")
        for stream in list(self.vad_streams):
            stream.emit(event)

    def _stt_event(self, kind: str, text: str = "") -> None:
        _, stt, _, _, _, _ = _sdk()
        etype = {"start": stt.SpeechEventType.START_OF_SPEECH,
                 "interim": stt.SpeechEventType.INTERIM_TRANSCRIPT,
                 "final": stt.SpeechEventType.FINAL_TRANSCRIPT,
                 "end": stt.SpeechEventType.END_OF_SPEECH}[kind]
        alternatives = ([stt.SpeechData(language="en", text=text, confidence=1.0)]
                        if kind in {"interim", "final"} else [])
        event = stt.SpeechEvent(type=etype, alternatives=alternatives)
        for stream in list(self.stt_streams):
            stream.emit(event)

    async def speak(self, text: str, *, final_delay: float = 0.25, interim: bool = True,
                    words_per_sec: float = SPEECH_WORDS_PER_SEC) -> dict:
        """One utterance: VAD start, word-paced interims, VAD end, STT final."""
        words = (text or "").split()
        started = time.monotonic()
        self.speaking = True
        self._vad_event("start", speech=0.0)
        self._stt_event("start")
        spoken = 0.0
        step = 1.0 / words_per_sec
        for index in range(1, len(words) + 1):
            await asyncio.sleep(step / self.speed)
            spoken += step
            self._vad_event("inference", speech=spoken)
            if interim:
                self._stt_event("interim", " ".join(words[:index]))
        self._vad_event("end", speech=spoken, silence=0.0)
        self.speaking = False
        ended = time.monotonic()
        await asyncio.sleep(final_delay / self.speed)
        if text.strip():
            self._stt_event("final", text)
        self._stt_event("end")
        row = {"text_words": len(words), "speech_sec": spoken, "started": started, "ended": ended,
               "final_at": time.monotonic()}
        self.events.append(row)
        return row


def scripted_vad(channel: CandidateChannel):
    _, _, _, vad, _, _ = _sdk()

    class _Stream(vad.VADStream):
        def __init__(self, owner):
            super().__init__(owner)
            channel.vad_streams.append(self)

        def emit(self, event):
            if not self._event_ch.closed:
                self._event_ch.send_nowait(event)

        async def _main_task(self) -> None:
            try:
                async for _ in self._input_ch:
                    pass
                await asyncio.Event().wait()
            finally:
                if self in channel.vad_streams:
                    channel.vad_streams.remove(self)

    class ScriptedVAD(vad.VAD):
        def __init__(self):
            super().__init__(capabilities=vad.VADCapabilities(update_interval=0.032))

        @property
        def model(self) -> str:
            return "m036-scripted-vad"

        @property
        def provider(self) -> str:
            return "m036-simulator"

        def stream(self):
            return _Stream(self)

    return ScriptedVAD()


def scripted_stt(channel: CandidateChannel):
    _, stt, _, _, _, _ = _sdk()

    class _Stream(stt.RecognizeStream):
        def __init__(self, owner, conn_options):
            super().__init__(stt=owner, conn_options=conn_options)
            channel.stt_streams.append(self)

        def emit(self, event):
            if not self._event_ch.closed:
                self._event_ch.send_nowait(event)

        async def _run(self) -> None:
            try:
                async for _ in self._input_ch:
                    pass
                await asyncio.Event().wait()
            finally:
                if self in channel.stt_streams:
                    channel.stt_streams.remove(self)

    class ScriptedSTT(stt.STT):
        def __init__(self):
            super().__init__(capabilities=stt.STTCapabilities(streaming=True, interim_results=True))

        @property
        def model(self) -> str:
            return "m036-scripted-stt"

        @property
        def provider(self) -> str:
            return "m036-simulator"

        async def _recognize_impl(self, buffer, *, language=None, conn_options=None):
            raise NotImplementedError("scripted STT is stream-only")

        def stream(self, *, language=None, conn_options=None):
            from livekit.agents.types import DEFAULT_API_CONNECT_OPTIONS
            return _Stream(self, conn_options or DEFAULT_API_CONNECT_OPTIONS)

    return ScriptedSTT()


class TtsLedger:
    """Every text the SDK sent to TTS, with failure-injection controls."""

    def __init__(self, *, speed: float = 1.0) -> None:
        self.speed = speed
        self.requests: list[dict] = []
        self.fail_next = 0
        self.stall_next = 0
        self.empty_next = 0
        #: Optional one-shot hold: the FIRST text matching ``match`` waits
        #: (bounded by ``max_sec``) until ``release()`` is true before any
        #: audio exists, so a reply can be cut before its first frame.
        self.hold_first: dict | None = None


def memory_tts(ledger: TtsLedger):
    _, _, tts, _, _, _ = _sdk()

    class _Chunked(tts.ChunkedStream):
        async def _run(self, output_emitter) -> None:
            text = self.input_text
            row = {"text": text, "at": time.monotonic(), "outcome": "synthesized"}
            ledger.requests.append(row)
            output_emitter.initialize(request_id=f"m036-{len(ledger.requests)}", sample_rate=SAMPLE_RATE,
                                      num_channels=1, mime_type="audio/pcm")
            if ledger.fail_next > 0:
                ledger.fail_next -= 1
                row["outcome"] = "error"
                from livekit.agents import APIConnectionError
                raise APIConnectionError("m036 injected tts failure", retryable=False)
            if ledger.stall_next > 0:
                ledger.stall_next -= 1
                row["outcome"] = "stalled"
                await asyncio.Event().wait()
            if ledger.empty_next > 0:
                ledger.empty_next -= 1
                row["outcome"] = "empty"
                output_emitter.flush()
                return
            hold = ledger.hold_first
            if hold is not None and not hold.get("used") and hold["match"](text):
                hold["used"] = True
                row["outcome"] = "held"
                engage = hold.get("on_engage")
                if callable(engage):
                    engage()
                deadline = time.monotonic() + float(hold.get("max_sec", 10.0))
                while not hold["release"]() and time.monotonic() < deadline:
                    await asyncio.sleep(0.005)
                row["released_at"] = time.monotonic()
                row["outcome"] = "synthesized_after_hold"
            seconds = speech_seconds(text)
            samples = max(1, int(SAMPLE_RATE * seconds))
            output_emitter.push(b"\x00\x00" * samples)
            output_emitter.flush()

    class MemoryTTS(tts.TTS):
        def __init__(self):
            super().__init__(capabilities=tts.TTSCapabilities(streaming=False), sample_rate=SAMPLE_RATE,
                             num_channels=1)

        @property
        def model(self) -> str:
            return "m036-silent-tts"

        @property
        def provider(self) -> str:
            return "m036-simulator"

        def synthesize(self, text, *, conn_options=None):
            from livekit.agents.types import DEFAULT_API_CONNECT_OPTIONS
            return _Chunked(tts=self, input_text=text, conn_options=conn_options or DEFAULT_API_CONNECT_OPTIONS)

    return MemoryTTS()


class SpokenLedger:
    """What the SDK forwarded to the transcription output, one row per flush.

    This is the bot line the candidate is treated as hearing (every speech:
    ``say()`` fixed copy, generated replies, fallbacks), including lines that
    never become chat-context items. Production's RoomIO puts a
    TranscriptSynchronizer in front of this sink; the simulator does not, so
    an interrupted line is recorded in full and flagged by its audio segment.
    """

    def __init__(self, on_line=None) -> None:
        self.lines: list[dict] = []
        self.on_line = on_line


def memory_text_output(ledger: SpokenLedger):
    _, _, _, _, _, io = _sdk()

    class MemoryTextOutput(io.TextOutput):
        def __init__(self):
            super().__init__(label="m036-memory-text", next_in_chain=None)
            self._buffer: list[str] = []

        async def capture_text(self, text: str) -> None:
            self._buffer.append(text or "")

        def flush(self) -> None:
            text = " ".join("".join(self._buffer).split())
            self._buffer = []
            if not text:
                return
            row = {"text": text, "at": time.monotonic()}
            ledger.lines.append(row)
            if ledger.on_line is not None:
                ledger.on_line(row)

    return MemoryTextOutput()


class OutputLedger:
    def __init__(self, *, speed: float = 1.0, stalled: bool = False) -> None:
        self.speed = speed
        self.stalled = stalled
        self.segments: list[dict] = []


def memory_output(ledger: OutputLedger):
    """Paced in-memory playout: audio 'plays' for its duration / speed."""
    _, _, _, _, _, io = _sdk()

    class MemoryAudioOutput(io.AudioOutput):
        def __init__(self):
            super().__init__(label="m036-memory", capabilities=io.AudioOutputCapabilities(pause=False),
                             sample_rate=SAMPLE_RATE)
            self._pending = 0.0
            self._segment = None
            self._finisher = None
            self.tasks: set = set()

        async def capture_frame(self, frame) -> None:
            await super().capture_frame(frame)
            if self._segment is None:
                self._segment = {"started": time.monotonic(), "duration": 0.0, "outcome": "playing"}
                ledger.segments.append(self._segment)
                self.on_playback_started(created_at=time.time())
            self._pending += frame.duration
            self._segment["duration"] = self._pending

        def flush(self) -> None:
            super().flush()
            segment, duration = self._segment, self._pending
            if segment is None:
                return
            if ledger.stalled:
                segment["outcome"] = "stalled"
                return

            async def finish() -> None:
                await asyncio.sleep(duration / ledger.speed)
                if segment.get("outcome") == "playing":
                    segment.update(outcome="played", ended=time.monotonic())
                    self._reset(segment)
                    self.on_playback_finished(playback_position=duration, interrupted=False)

            task = asyncio.ensure_future(finish())
            self._finisher = task
            self.tasks.add(task)
            task.add_done_callback(self.tasks.discard)

        def _reset(self, segment) -> None:
            if self._segment is segment:
                self._segment, self._pending = None, 0.0

        def clear_buffer(self) -> None:
            segment = self._segment
            if segment is None:
                return
            elapsed = (time.monotonic() - segment["started"]) * ledger.speed
            position = min(segment["duration"], max(0.0, elapsed))
            if segment.get("outcome") == "stalled":
                # A stalled segment never played: keep that evidence when the
                # session later clears it (teardown, barge-in).
                position = 0.0
                segment.update(ended=time.monotonic(), position=position, cleared=True)
            else:
                segment.update(outcome="interrupted", ended=time.monotonic(), position=position)
            if self._finisher is not None:
                self._finisher.cancel()
            self._reset(segment)
            self.on_playback_finished(playback_position=position, interrupted=True)

    return MemoryAudioOutput()
