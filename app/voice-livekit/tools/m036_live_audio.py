"""Test-only PCM, cache, real-time playback and common-clock recording.

No SDK imports: deterministic tests inject a clock, sleeper and synthesizer.
Audio is mono little-endian signed PCM16. Disk artifacts belong outside git.
"""
from __future__ import annotations

import asyncio
from array import array
from dataclasses import dataclass
import hashlib
import json
import math
from pathlib import Path
import random
import sys
import time
import wave

RATE = 16000
FRAME_SECONDS = .02


def samples(pcm):
    values = array("h")
    values.frombytes(pcm)
    if sys.byteorder != "little":
        values.byteswap()
    return values


def pcm_bytes(values):
    result = array("h", (max(-32768, min(32767, round(x))) for x in values))
    if sys.byteorder != "little":
        result.byteswap()
    return result.tobytes()


def _resample_numpy(pcm, source, target, cutoff, width):
    import numpy as np
    data = np.frombuffer(pcm, dtype="<i2").astype(np.float64)
    count = round(len(data) * target / source)
    taps = np.arange(-width, width + 1)
    output = np.empty(count)
    # Blocked so a long clip never allocates one huge (n x taps) matrix.
    for begin in range(0, count, 8192):
        position = np.arange(begin, min(count, begin + 8192)) * source / target
        index = np.floor(position).astype(np.int64)[:, None] + taps[None, :]
        distance = position[:, None] - index
        valid = (index >= 0) & (index < len(data)) & (np.abs(distance) < width)
        x = np.pi * distance * cutoff
        with np.errstate(invalid="ignore", divide="ignore"):
            sinc = np.where(x == 0, 1., np.sin(x) / np.where(x == 0, 1., x))
        kernel = sinc * (.5 + .5 * np.cos(np.pi * distance / width)) * valid
        values = data[np.clip(index, 0, len(data) - 1)]
        weight = kernel.sum(axis=1)
        output[begin:begin + len(position)] = np.where(
            weight != 0, (values * kernel).sum(axis=1) / np.where(weight != 0, weight, 1.), 0.)
    return np.clip(np.round(output), -32768, 32767).astype("<i2").tobytes()


def resample(pcm, source, target):
    """Windowed-sinc low-pass resampling, including anti-alias filtering.

    numpy (present with the real SDK) is used when importable; the identical
    pure-Python kernel keeps bare-Python tests dependency-free.
    """
    if source == target:
        return pcm
    if not pcm:
        return b""
    cutoff = min(1., target / source) * .90
    width = 16
    try:
        return _resample_numpy(pcm, source, target, cutoff, width)
    except ImportError:
        pass
    data = samples(pcm)
    output = []
    for index in range(round(len(data) * target / source)):
        position = index * source / target
        middle = int(position)
        total = weight = 0.
        for j in range(max(0, middle - width), min(len(data), middle + width + 1)):
            distance = position - j
            if abs(distance) >= width:
                continue
            x = math.pi * distance * cutoff
            kernel = (math.sin(x) / x if x else 1.) * (.5 + .5 * math.cos(math.pi * distance / width))
            total += data[j] * kernel
            weight += kernel
        output.append(total / weight if weight else 0)
    return pcm_bytes(output)


def telephone(pcm, rate, *, noise=0., gain=1., seed=17):
    """8 kHz down/up path with DC rejection; no claim of SIP codec emulation."""
    down = samples(resample(pcm, rate, 8000))
    rng = random.Random(seed)
    previous = filtered = 0.
    output = []
    for value in down:
        # First order 300 Hz high-pass; resampler supplies anti-alias low-pass.
        filtered = .79 * (filtered + value - previous)
        previous = value
        output.append(filtered * gain + rng.gauss(0., noise * 32767))
    return resample(pcm_bytes(output), 8000, RATE)


def silence_noise(seconds, noise):
    """Seeded line noise (or digital silence) for a no-speech caller line."""
    rng = random.Random(17)
    return pcm_bytes(rng.gauss(0, noise * 32767) for _ in range(round(RATE * seconds)))


def read_clip(path):
    with wave.open(str(path), "rb") as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2:
            raise ValueError("expected mono PCM16 cache")
        return handle.readframes(handle.getnframes()), handle.getframerate()


def write_clip(path, pcm, rate=RATE):
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(pcm)


CALLER_VOICE = "deven_en_conversation"  # male: never the bot's simran voices
CALLER_MODEL = "bulbul:v4-flash"


class ClipCache:
    def __init__(self, directory, synthesize, *, voice=CALLER_VOICE, model=CALLER_MODEL):
        self.directory, self.synthesize = Path(directory), synthesize
        self.voice, self.model = voice, model
        self.directory.mkdir(parents=True, exist_ok=True)
        self.hits = self.misses = 0
        self.synthesized_seconds = 0.  # billed TTS audio (cache misses only)

    async def get(self, text, *, rate=1.):
        identity = {"text": text, "pace": rate, "voice": self.voice,
                    "model": self.model, "pcm": 22050, "version": 1}
        key = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        path = self.directory / (key + ".wav")
        if path.exists():
            self.hits += 1
            return read_clip(path)
        self.misses += 1
        pcm, sample_rate = await self.synthesize(text, rate)
        if not pcm:
            raise ValueError("empty caller synthesis")
        self.synthesized_seconds += len(pcm) / (2 * sample_rate)
        temporary = path.with_suffix(".tmp")
        write_clip(temporary, pcm, sample_rate)
        temporary.replace(path)
        return pcm, sample_rate


class Timeline:
    # perf_counter: monotonic AND high resolution everywhere; Windows'
    # time.monotonic ticks in ~15.6 ms steps, which made distinct events equal.
    def __init__(self, clock=time.perf_counter):
        self.clock = clock
        self.origin = clock()
        self.events = []

    def now(self):
        return self.clock() - self.origin

    def add(self, kind, **fields):
        row = {"kind": kind, "t": self.now(), **fields}
        self.events.append(row)
        return row


class Recorder:
    """Sparse frame storage, rendered to one common-clock stereo file at end."""
    def __init__(self):
        self.frames = {"caller": [], "bot": []}

    def add(self, channel, at, pcm):
        self.frames[channel].append((max(0, round(at * RATE)), pcm))

    def render(self, channel):
        length = max((at + len(pcm) // 2 for at, pcm in self.frames[channel]), default=0)
        try:
            import numpy as np
        except ImportError:
            np = None
        if np is not None:
            # Vectorised: the per-sample loop took ~5 s for a 7-minute call.
            mixed = np.zeros(length, dtype=np.int32)
            for at, pcm in self.frames[channel]:
                data = np.frombuffer(pcm, dtype="<i2")
                mixed[at:at + len(data)] += data
            result = array("h")
            result.frombytes(np.clip(mixed, -32768, 32767).astype("<i2").tobytes())
            if sys.byteorder != "little":
                result.byteswap()
            return result
        result = array("h", [0]) * length
        for at, pcm in self.frames[channel]:
            for index, value in enumerate(samples(pcm)):
                result[at + index] = max(-32768, min(32767, result[at + index] + value))
        return result

    def save(self, path):
        caller, bot = self.render("caller"), self.render("bot")
        length = max(len(caller), len(bot))
        interleaved = array("h", [0]) * (length * 2)
        interleaved[0:len(caller) * 2:2] = caller
        interleaved[1:len(bot) * 2 + 1:2] = bot
        with wave.open(str(path), "wb") as handle:
            handle.setnchannels(2)
            handle.setsampwidth(2)
            handle.setframerate(RATE)
            if sys.byteorder != "little":
                interleaved.byteswap()
            handle.writeframes(interleaved.tobytes())


class Pacer:
    """Real-time playout on an ABSOLUTE schedule (like ``Caller.play``).

    Each chunk is placed at ``anchor + audio already scheduled`` and the
    caller sleeps until that chunk's end, so timer overshoot never
    accumulates (relative 20 ms sleeps ran ~1.5x slow on Windows) and the
    recorded track has no inserted silence. Only a real underrun, the next
    chunk arriving more than ``underrun`` seconds after its slot, re-anchors;
    that gap is real silence and is returned so it can be measured.
    """

    def __init__(self, clock, sleep=asyncio.sleep, *, underrun=.1):
        self.clock, self.sleep, self.underrun = clock, sleep, underrun
        self.anchor = None
        self.offset = 0.

    def reset(self):
        self.anchor = None
        self.offset = 0.

    def place(self, duration):
        """``(start, gap)`` for the next chunk; gap > 0 only on an underrun."""
        now, gap = self.clock(), 0.
        if self.anchor is not None and now - (self.anchor + self.offset) > self.underrun:
            gap = now - (self.anchor + self.offset)
            self.anchor = None
        if self.anchor is None:
            self.anchor, self.offset = now, 0.
        start = self.anchor + self.offset
        self.offset += duration
        return start, gap

    async def wait(self):
        await self.sleep(max(0., self.anchor + self.offset - self.clock()))


@dataclass(frozen=True)
class Behaviour:
    pause: float = .35
    mid_pause: float = 0.
    mid_fraction: float = .5
    barge_offset: float | None = None
    backchannel: bool = False
    silence: float = 0.
    noise: float = 0.
    pace: float = 1.
    gain: float = 1.
    reconnect: bool = False

    def __post_init__(self):
        if not (0 <= self.pause <= 120 and 0 <= self.mid_pause <= 120
                and 0 <= self.mid_fraction <= 1 and 0 <= self.silence <= 120
                and 0 <= self.noise <= .5 and .5 <= self.pace <= 2
                and 0 <= self.gain <= 2
                and (self.barge_offset is None or 0 <= self.barge_offset <= 120)):
            raise ValueError("invalid behaviour bounds")


class Caller:
    def __init__(self, cache, timeline, recorder, feed, *, sleep=asyncio.sleep):
        self.cache, self.timeline, self.recorder = cache, timeline, recorder
        self.feed, self.sleep = feed, sleep

    async def prepare(self, text, behaviour):
        # The DSP is CPU-bound (~0.7 s per 10 s clip): run it OFF the event
        # loop, which other concurrent calls share for real-time audio.
        if not text:
            return await asyncio.to_thread(silence_noise, behaviour.silence, behaviour.noise)
        pcm, rate = await self.cache.get(text, rate=behaviour.pace)
        pcm = await asyncio.to_thread(telephone, pcm, rate, noise=behaviour.noise, gain=behaviour.gain)
        if behaviour.mid_pause:
            split = round(len(pcm) // 2 * behaviour.mid_fraction) * 2
            pcm = pcm[:split] + b"\0\0" * round(behaviour.mid_pause * RATE) + pcm[split:]
        return pcm

    async def play(self, pcm, behaviour, *, turn, bot_start=None, speech=True):
        """Play paced 20 ms frames. ``speech=False`` marks silence/noise only.

        A barge-in is scheduled on the bot's ACTUAL first audible frame
        (``bot_start``), never on when the reply was requested.
        """
        target = ((bot_start + behaviour.barge_offset) if behaviour.barge_offset is not None
                  and bot_start is not None else self.timeline.now() + behaviour.pause)
        await self.sleep(max(0., target - self.timeline.now()))
        start = self.timeline.now()
        self.timeline.add("caller_start", turn=turn, backchannel=behaviour.backchannel,
                          requested_t=target, speech=speech)
        step = round(RATE * FRAME_SECONDS) * 2
        for index, offset in enumerate(range(0, len(pcm), step)):
            slot = start + index * FRAME_SECONDS
            await self.sleep(max(0., slot - self.timeline.now()))
            frame = pcm[offset:offset + step]
            # Record at the frame's SLOT, not at the (jittered) wake-up time:
            # the consumer receives one contiguous stream, and the recorder
            # sums overlapping frames, so wake-up placement (Windows timers
            # overshoot by up to ~15 ms) overlapped and gapped the caller track.
            self.recorder.add("caller", slot, frame)
            if any(abs(x) > 200 for x in samples(frame)):
                self.timeline.add("caller_voiced", t=slot)
            self.feed(frame)
        await self.sleep(max(0., start + len(pcm) / (2 * RATE) - self.timeline.now()))
        self.timeline.add("caller_end", turn=turn, speech=speech,
                          backchannel=behaviour.backchannel)
