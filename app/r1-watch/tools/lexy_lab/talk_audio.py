"""``talk``: end of speech, the microphone and the speakers. ``sounddevice`` is imported lazily.

``Endpointer`` turns 32 ms microphone frames (16 kHz mono float) into utterances with a voice
activity model: the watcher's Silero VAD (``r1_watch.vad.SileroVad``) on the laptop, or the
dependency-free ``EnergyVad`` in tests. Speech starts after ``start_ms`` of frames at or above
0.5 and ends after ``end_silence_ms`` below 0.35 (the watcher's own on/off thresholds); a run
shorter than ``min_voiced_ms`` is dropped. ``flush`` hands back the speech so far (used when Lexy
speaks over the candidate). Times are milliseconds on the caller's clock.

``SoundPlayer`` plays queued segments through the default speakers and can be cut at once; it
reports each segment's start, end and cut through a callback (called on the audio thread).
"""

from __future__ import annotations

import io
import threading
import wave
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import numpy as np

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 512
FRAME_MS = FRAME_SAMPLES * 1000 // SAMPLE_RATE  # 32
ON_THRESHOLD = 0.5
OFF_THRESHOLD = 0.35


def to_int16(samples: np.ndarray) -> np.ndarray:
    return (np.clip(samples, -1.0, 1.0) * 32767).astype(np.int16)


def wav_bytes(pcm: np.ndarray, rate: int = SAMPLE_RATE) -> bytes:
    """Mono 16-bit WAV of ``pcm`` (int16, or float in -1..1)."""
    data = pcm if pcm.dtype == np.int16 else to_int16(pcm.astype(np.float32))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes(data.tobytes())
    return buf.getvalue()


def resample(samples: np.ndarray, src: int, dst: int) -> np.ndarray:
    """Linear resampling of mono float samples (good enough for speech playback)."""
    if src == dst or samples.size == 0:
        return samples.astype(np.float32)
    n = max(1, int(round(samples.size * dst / src)))
    x_new = np.linspace(0.0, samples.size - 1, n)
    return np.interp(x_new, np.arange(samples.size), samples).astype(np.float32)


@dataclass
class Utterance:
    pcm: np.ndarray  # int16 mono at 16 kHz
    start_ms: int
    end_ms: int  # end of the last voiced frame (the end of his speech)
    voiced_ms: int
    decided_ms: int  # when the end was decided (end_ms plus the silence wait)
    partial: bool = False

    @property
    def duration_ms(self) -> int:
        return int(self.pcm.size * 1000 / SAMPLE_RATE)

    def wav(self) -> bytes:
        return wav_bytes(self.pcm)


class Endpointer:
    def __init__(
        self,
        new_stream: Callable[[], Any],
        *,
        start_ms: int = 96,
        end_silence_ms: int = 700,
        min_voiced_ms: int = 250,
        preroll_ms: int = 320,
        max_ms: int = 25_000,
    ) -> None:
        self._new_stream = new_stream
        self.start_ms = start_ms
        self.end_silence_ms = end_silence_ms
        self.min_voiced_ms = min_voiced_ms
        self.max_ms = max_ms
        self._preroll: deque[tuple[int, np.ndarray]] = deque(maxlen=max(1, preroll_ms // FRAME_MS))
        self.reset()

    def reset(self) -> None:
        self._stream = self._new_stream()
        self._preroll.clear()
        self._run_ms = 0
        self._frames: list[np.ndarray] = []
        self._start_t: int | None = None
        self._last_voice: int | None = None
        self._silence_ms = 0
        self._voiced_ms = 0
        self.in_speech = False

    @property
    def last_voice_ms(self) -> int | None:
        return self._last_voice

    def feed(self, frame: np.ndarray, t_ms: int) -> list[tuple[str, Any]]:
        """One 512-sample frame starting at ``t_ms``: ``[("start", t)]``, ``[("end", Utterance)]`` or []."""
        prob = float(self._stream.prob(frame.astype(np.float32)))
        events: list[tuple[str, Any]] = []
        if not self.in_speech:
            self._preroll.append((t_ms, frame))
            if prob >= ON_THRESHOLD:
                self._run_ms += FRAME_MS
                if self._run_ms >= self.start_ms:
                    self.in_speech = True
                    run_frames = self._run_ms // FRAME_MS
                    items = list(self._preroll)
                    self._start_t = items[max(0, len(items) - run_frames)][0]
                    self._frames = [f for _, f in items]
                    self._voiced_ms = self._run_ms
                    self._last_voice = t_ms + FRAME_MS
                    self._silence_ms = 0
                    events.append(("start", self._start_t))
            else:
                self._run_ms = 0
            return events
        self._frames.append(frame)
        if prob >= OFF_THRESHOLD:
            self._last_voice = t_ms + FRAME_MS
            self._silence_ms = 0
            if prob >= ON_THRESHOLD:
                self._voiced_ms += FRAME_MS
        else:
            self._silence_ms += FRAME_MS
        too_long = self._start_t is not None and t_ms + FRAME_MS - self._start_t >= self.max_ms
        if self._silence_ms >= self.end_silence_ms or too_long:
            utt = self._take(t_ms + FRAME_MS, partial=False)
            if utt is not None:
                events.append(("end", utt))
        return events

    def flush(self, t_ms: int) -> Utterance | None:
        """The speech so far as a partial utterance (or None), and a clean start."""
        if not self.in_speech:
            self.reset()
            return None
        return self._take(t_ms, partial=True)

    def _take(self, decided_ms: int, partial: bool) -> Utterance | None:
        start, last, voiced = self._start_t or 0, self._last_voice or 0, self._voiced_ms
        tail_frames = max(0, self._silence_ms // FRAME_MS - 3)  # keep about 100 ms of the silence
        frames = self._frames[: len(self._frames) - tail_frames] if tail_frames else self._frames
        pcm = to_int16(np.concatenate(frames)) if frames else np.zeros(0, dtype=np.int16)
        self.reset()
        if voiced < self.min_voiced_ms:
            return None
        return Utterance(pcm, start, last, voiced, decided_ms, partial)


# ── microphone ──────────────────────────────────────────────────────────────


#: a device latency above this is not believed (some drivers report nonsense); 0 is used instead
MAX_DEVICE_DELAY_S = 1.0


def _clamp_delay(seconds: float) -> float:
    return seconds if 0.0 <= seconds <= MAX_DEVICE_DELAY_S else 0.0


def input_delay_s(time_info: Any, frames: int, rate: int) -> float:
    """How long ago the END of this input block reached the converter (PortAudio's
    ``inputBufferAdcTime`` is the block's first sample), or 0 when the driver gives no time."""
    try:
        return _clamp_delay(float(time_info.currentTime) - float(time_info.inputBufferAdcTime) - frames / rate)
    except (AttributeError, TypeError, ValueError):
        return 0.0


def output_delay_s(time_info: Any) -> float:
    """How long until this output block is HEARD (``outputBufferDacTime``), or 0 without a time."""
    try:
        return _clamp_delay(float(time_info.outputBufferDacTime) - float(time_info.currentTime))
    except (AttributeError, TypeError, ValueError):
        return 0.0


class Microphone:
    """16 kHz mono input in 512-sample blocks; ``on_frame(samples, monotonic_s)`` on the audio thread,
    stamped when the block's last sample was CAPTURED (the driver's input latency taken off)."""

    def __init__(self, on_frame: Callable[[np.ndarray, float], None], device: Any = None) -> None:
        self._on_frame = on_frame
        self._device = device
        self._stream: Any = None
        self.name = "?"
        self.delay_ms: int | None = None  # the last input latency the driver reported

    def _on_block(self, indata: Any, frames: int, time_info: Any) -> None:
        import time

        delay = input_delay_s(time_info, frames, SAMPLE_RATE)
        self.delay_ms = int(delay * 1000)
        self._on_frame(indata[:, 0].copy(), time.monotonic() - delay)

    def start(self) -> None:
        import sounddevice as sd

        def callback(indata: Any, frames: int, time_info: Any, _status: Any) -> None:
            self._on_block(indata, frames, time_info)

        info = sd.query_devices(self._device, kind="input")
        self.name = str(info.get("name", "?"))
        self._stream = sd.InputStream(
            samplerate=SAMPLE_RATE, channels=1, dtype="float32", blocksize=FRAME_SAMPLES, device=self._device, callback=callback
        )
        self._stream.start()

    def stop(self) -> None:
        if self._stream is not None:
            self._stream.stop()
            self._stream.close()
            self._stream = None


# ── speakers ────────────────────────────────────────────────────────────────


@dataclass
class Segment:
    """One piece of her speech: a sentence of a reply, or a face line."""

    seg_id: int
    text: str
    kind: str  # reply | first | repeat | past | ack | reentry | answer | stalled | close | second_person | opener
    interruptible: bool
    samples: np.ndarray = field(repr=False, default_factory=lambda: np.zeros(0, dtype=np.float32))
    rate: int = SAMPLE_RATE
    meta: dict[str, Any] = field(default_factory=dict)

    @property
    def duration_ms(self) -> int:
        return int(self.samples.size * 1000 / max(1, self.rate))


class SoundPlayer:
    """Default speakers. ``on_event(kind, segment, monotonic_s)`` with kind start | done | cut."""

    def __init__(self, on_event: Callable[[str, Segment, float], None], device: Any = None) -> None:
        self._on_event = on_event
        self._device = device
        self._lock = threading.Lock()
        self._queue: deque[tuple[Segment, np.ndarray]] = deque()
        self._current: tuple[Segment, np.ndarray] | None = None
        self._pos = 0
        self._stream: Any = None
        self.rate = 48_000
        self.name = "?"
        self.delay_ms: int | None = None  # the last output latency the driver reported

    def start(self) -> None:
        import sounddevice as sd

        info = sd.query_devices(self._device, kind="output")
        self.name = str(info.get("name", "?"))
        self.rate = int(info.get("default_samplerate") or 48_000)
        self._stream = sd.OutputStream(samplerate=self.rate, channels=1, dtype="float32", device=self._device, callback=self._callback)
        self._stream.start()

    def stop_stream(self) -> None:
        if self._stream is not None:
            self._stream.stop()
            self._stream.close()
            self._stream = None

    @property
    def busy(self) -> bool:
        with self._lock:
            return self._current is not None or bool(self._queue)

    @property
    def current(self) -> Segment | None:
        with self._lock:
            return self._current[0] if self._current else (self._queue[0][0] if self._queue else None)

    def enqueue(self, seg: Segment) -> None:
        data = resample(seg.samples, seg.rate, self.rate)
        with self._lock:
            self._queue.append((seg, data))

    def stop(self) -> list[Segment]:
        """Cut what is playing and drop the queue; returns the cut segments."""
        import time

        with self._lock:
            cut = ([self._current[0]] if self._current else []) + [s for s, _ in self._queue]
            self._current = None
            self._queue.clear()
            self._pos = 0
        now = time.monotonic()
        for seg in cut:
            self._on_event("cut", seg, now)
        return cut

    def drop_queued(self) -> list[Segment]:
        """Drop the interruptible segments that have not started yet (her reply sentences, a
        re-entry): the face went away and they would be said to an empty chair."""
        import time

        with self._lock:
            dropped = [s for s, _ in self._queue if s.interruptible]
            self._queue = deque((s, d) for s, d in self._queue if not s.interruptible)
        now = time.monotonic()
        for seg in dropped:
            self._on_event("cut", seg, now)
        return dropped

    def _mix(self, frames: int) -> tuple[np.ndarray, list[tuple[str, Segment, int]]]:
        """The next ``frames`` samples and the (start | done, segment, sample offset in the block) events."""
        out = np.zeros(frames, dtype=np.float32)
        filled = 0
        events: list[tuple[str, Segment, int]] = []
        with self._lock:
            while filled < frames:
                if self._current is None:
                    if not self._queue:
                        break
                    self._current = self._queue.popleft()
                    self._pos = 0
                    events.append(("start", self._current[0], filled))
                seg, data = self._current
                take = min(frames - filled, data.size - self._pos)
                out[filled : filled + take] = data[self._pos : self._pos + take]
                filled += take
                self._pos += take
                if self._pos >= data.size:
                    events.append(("done", seg, filled))
                    self._current = None
        return out, events

    def _callback(self, outdata: Any, frames: int, time_info: Any, _status: Any) -> None:
        import time

        out, events = self._mix(frames)
        outdata[:, 0] = out
        # an event's time is when it is HEARD: the driver's output latency plus its place in the block
        delay = output_delay_s(time_info)
        self.delay_ms = int(delay * 1000)
        now = time.monotonic() + delay
        for kind, seg, offset in events:
            self._on_event(kind, seg, now + offset / self.rate)


class SilentPlayer(SoundPlayer):
    """``--mute``: the same queue, timing and start/done/cut events as ``SoundPlayer``, played into
    nothing. A thread consumes the audio in real time (20 ms blocks at 16 kHz); no output device is
    opened and ``sounddevice`` is never imported."""

    BLOCK = 320

    def __init__(self, on_event: Callable[[str, Segment, float], None]) -> None:
        super().__init__(on_event)
        self.rate = SAMPLE_RATE
        self.name = "none (--mute: nothing is played aloud)"
        self._stop_evt = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        self._thread = threading.Thread(target=self._run, daemon=True)
        self._thread.start()

    def _run(self) -> None:
        import time

        block_s = self.BLOCK / self.rate
        next_t = time.monotonic()
        while not self._stop_evt.is_set():
            _out, events = self._mix(self.BLOCK)
            now = time.monotonic()
            for kind, seg, offset in events:
                self._on_event(kind, seg, now + offset / self.rate)
            next_t += block_s
            time.sleep(max(0.0, next_t - time.monotonic()))

    def stop_stream(self) -> None:
        self._stop_evt.set()
        if self._thread is not None:
            self._thread.join(timeout=1.0)
            self._thread = None
