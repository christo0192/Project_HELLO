"""Voice activity: per-participant 16 kHz audio -> speaking spans and answers (design section 3).

Engine choice: Silero VAD v5.1.2 (ONNX, MIT), run with ONNX Runtime. It works on 512-sample frames
(32 ms at 16 kHz) with a 64-sample context and a recurrent state per stream, exactly as Silero's own
``OnnxWrapper`` does. One ``InferenceSession`` is shared (``run`` is thread-safe); the state lives in
each stream. ``EnergyVad`` implements the same interface without native code; it is used by the
logic tests and the offline tools, never as a silent production fallback (``/v1/ready`` stays
false when Silero cannot load).

``SpeechSegmenter`` turns frame probabilities into events on Recall's absolute clock: a voiced run
starts when the probability reaches 0.5 and ends below 0.35; runs under 300 ms are dropped; runs
less than 1.5 s apart are merged into one answer. ``AudioFeeder`` frames the incoming PCM chunks
(base64 S16LE mono) by their absolute timestamps and resets a stream across a gap.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Literal, Protocol

import numpy as np

SAMPLE_RATE = 16_000
FRAME_SAMPLES = 512
FRAME_MS = FRAME_SAMPLES * 1000 // SAMPLE_RATE  # 32
CONTEXT_SAMPLES = 64
ON_THRESHOLD = 0.5
OFF_THRESHOLD = 0.35
MIN_SPEECH_MS = 300
MERGE_GAP_MS = 1500
GAP_RESET_MS = 250  # a timestamp jump larger than this restarts framing at the new time


class VadStream(Protocol):
    def prob(self, frame: np.ndarray) -> float: ...


class VadModel(Protocol):
    name: str

    def new_stream(self) -> VadStream: ...


class EnergyVad:
    """Dependency-free detector: frame RMS in dBFS mapped onto 0..1 around a threshold."""

    name = "energy"

    def __init__(self, threshold_dbfs: float = -42.0) -> None:
        self.threshold_dbfs = threshold_dbfs

    def new_stream(self) -> _EnergyStream:
        return _EnergyStream(self.threshold_dbfs)


class _EnergyStream:
    def __init__(self, threshold_dbfs: float) -> None:
        self._threshold = threshold_dbfs

    def prob(self, frame: np.ndarray) -> float:
        rms = float(np.sqrt(np.mean(np.square(frame, dtype=np.float64)))) if frame.size else 0.0
        dbfs = 20.0 * np.log10(max(rms, 1e-9))
        return float(1.0 / (1.0 + np.exp(-(dbfs - self._threshold) / 2.0)))


class SileroVad:
    name = "silero_v5"

    def __init__(self, model_path: str) -> None:
        import onnxruntime as ort  # native: imported only when the real engine is built

        if not os.path.isfile(model_path):
            raise FileNotFoundError("vad_model_missing")
        options = ort.SessionOptions()
        options.intra_op_num_threads = 1
        options.inter_op_num_threads = 1
        self._session = ort.InferenceSession(model_path, sess_options=options, providers=["CPUExecutionProvider"])
        names = {i.name for i in self._session.get_inputs()}
        if names != {"input", "state", "sr"}:
            raise RuntimeError("vad_model_unexpected_inputs")
        self._sr = np.array(SAMPLE_RATE, dtype=np.int64)

    def new_stream(self) -> _SileroStream:
        return _SileroStream(self._session, self._sr)

    def warm_up(self) -> float:
        stream = self.new_stream()
        t = np.arange(FRAME_SAMPLES, dtype=np.float32) / SAMPLE_RATE
        tone = (0.3 * np.sin(2 * np.pi * 220.0 * t)).astype(np.float32)
        return stream.prob(tone)


class _SileroStream:
    def __init__(self, session: object, sr: np.ndarray) -> None:
        self._session = session
        self._sr = sr
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros((1, CONTEXT_SAMPLES), dtype=np.float32)

    def prob(self, frame: np.ndarray) -> float:
        x = np.concatenate([self._context, frame.reshape(1, FRAME_SAMPLES).astype(np.float32)], axis=1)
        out, state = self._session.run(None, {"input": x, "state": self._state, "sr": self._sr})  # type: ignore[attr-defined]
        self._state = state
        self._context = x[:, -CONTEXT_SAMPLES:]
        return float(out[0][0])


@dataclass(frozen=True)
class VoicedRun:
    start_ms: int
    end_ms: int


@dataclass
class Answer:
    start_ms: int
    end_ms: int
    runs: list[VoicedRun] = field(default_factory=list)

    @property
    def voiced_ms(self) -> int:
        return sum(r.end_ms - r.start_ms for r in self.runs)

    @property
    def duration_ms(self) -> int:
        return self.end_ms - self.start_ms


@dataclass(frozen=True)
class SpeechEvent:
    kind: Literal["run", "answer_start", "answer_end"]
    t_ms: int
    run: VoicedRun | None = None
    answer: Answer | None = None


class SpeechSegmenter:
    """Frame probabilities -> confirmed voiced runs and merged answers. Pure; time from the caller."""

    def __init__(self, *, min_speech_ms: int = MIN_SPEECH_MS, merge_gap_ms: int = MERGE_GAP_MS) -> None:
        self._min = min_speech_ms
        self._gap = merge_gap_ms
        self._run_start: int | None = None
        self._run_last: int | None = None
        self._answer: Answer | None = None
        self.voiced_ms_total = 0

    @property
    def in_answer(self) -> bool:
        return self._answer is not None

    @property
    def in_run(self) -> bool:
        """True while a voiced run is open (the frame just fed was voiced)."""
        return self._run_start is not None

    @property
    def voiced_now(self) -> bool:
        return self._run_start is not None and self._run_last is not None and self._run_last - self._run_start >= self._min

    def open_answer(self) -> Answer | None:
        return self._answer

    def feed(self, t_ms: int, prob: float, frame_ms: int = FRAME_MS) -> list[SpeechEvent]:
        events: list[SpeechEvent] = []
        voiced = prob >= ON_THRESHOLD if self._run_start is None else prob >= OFF_THRESHOLD
        if voiced:
            if self._run_start is None:
                self._run_start = t_ms
            self._run_last = t_ms + frame_ms
        elif self._run_start is not None:
            events.extend(self._close_run())
        events.extend(self._maybe_close_answer(t_ms + frame_ms))
        return events

    def _close_run(self) -> list[SpeechEvent]:
        assert self._run_start is not None and self._run_last is not None
        start, end = self._run_start, self._run_last
        self._run_start = self._run_last = None
        if end - start < self._min:
            return []
        run = VoicedRun(start, end)
        self.voiced_ms_total += end - start
        out = [SpeechEvent("run", end, run=run)]
        if self._answer is not None and start - self._answer.end_ms < self._gap:
            self._answer.runs.append(run)
            self._answer.end_ms = end
        else:
            if self._answer is not None:
                done = self._answer
                self._answer = None
                out.append(SpeechEvent("answer_end", done.end_ms, answer=done))
            self._answer = Answer(start, end, [run])
            out.append(SpeechEvent("answer_start", start, answer=self._answer))
        return out

    def _maybe_close_answer(self, now_ms: int) -> list[SpeechEvent]:
        if self._answer is None:
            return []
        if self._run_start is not None:
            return []  # a run is in progress: it may still join the answer
        if now_ms - self._answer.end_ms >= self._gap:
            done = self._answer
            self._answer = None
            return [SpeechEvent("answer_end", done.end_ms, answer=done)]
        return []

    def flush(self, now_ms: int) -> list[SpeechEvent]:
        """Close everything (end of call or a long gap in the audio)."""
        events: list[SpeechEvent] = []
        if self._run_start is not None:
            events.extend(self._close_run())
        if self._answer is not None:
            done = self._answer
            self._answer = None
            events.append(SpeechEvent("answer_end", done.end_ms, answer=done))
        return events


#: Optional per-frame hook: (frame start on the absolute clock, 512 float32 samples, voiced).
FrameHook = Callable[[int, np.ndarray, bool], None]


class AudioFeeder:
    """Frames one participant's PCM chunks into 512-sample frames on the absolute clock.

    ``on_frame`` (identity engines, task B2) receives every frame with its voiced flag; the samples
    stay in memory for the voice-continuity window and are never written anywhere.
    """

    def __init__(self, model: VadModel, on_frame: FrameHook | None = None) -> None:
        self.on_frame = on_frame
        self._model = model
        self._stream = model.new_stream()
        self._buf = np.zeros(0, dtype=np.float32)
        self._buf_t: int | None = None  # absolute time of the first sample in the buffer
        self.segmenter = SpeechSegmenter()
        self.frames = 0
        self.gaps = 0
        self.last_t_ms: int | None = None

    def feed(self, t_ms: int, pcm_s16le: bytes) -> list[SpeechEvent]:
        n = len(pcm_s16le) // 2
        if n == 0:
            return []
        samples = np.frombuffer(pcm_s16le[: n * 2], dtype="<i2").astype(np.float32) / 32768.0
        events: list[SpeechEvent] = []
        expected = None if self._buf_t is None else self._buf_t + (len(self._buf) * 1000) // SAMPLE_RATE
        if expected is None or abs(t_ms - expected) > GAP_RESET_MS:
            if expected is not None:
                self.gaps += 1
                events.extend(self.segmenter.flush(expected))
                self._stream = self._model.new_stream()
            self._buf = samples
            self._buf_t = t_ms
        else:
            self._buf = np.concatenate([self._buf, samples])
        while len(self._buf) >= FRAME_SAMPLES:
            frame = self._buf[:FRAME_SAMPLES]
            self._buf = self._buf[FRAME_SAMPLES:]
            frame_t = int(self._buf_t)  # type: ignore[arg-type]
            self._buf_t = frame_t + FRAME_MS
            prob = self._stream.prob(frame)
            self.frames += 1
            events.extend(self.segmenter.feed(frame_t, prob))
            if self.on_frame is not None:
                self.on_frame(frame_t, frame, self.segmenter.in_run)
        self.last_t_ms = t_ms + (n * 1000) // SAMPLE_RATE
        return events

    def advance(self, now_ms: int) -> list[SpeechEvent]:
        """Close an answer when the stream has gone quiet (no audio arriving at all)."""
        if self.last_t_ms is not None and now_ms - self.last_t_ms >= MERGE_GAP_MS:
            return self.segmenter.flush(self.last_t_ms)
        return []
