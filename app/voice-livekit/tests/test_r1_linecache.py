"""R1's Sarvam request budget, 429 counter and scripted-line cache (plan 5.2, 5.15, risk 18).

Pure python: the synthesizer is a fake, the clock is manual, the disk is a temporary
directory.  What a real Sarvam round trip does is pinned separately, against the installed
SDK, in ``test_r1_sdk_contract``.
"""
from __future__ import annotations

import ast
import asyncio
import os
import sys
import tempfile
import time
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_linecache
from r1_linecache import (
    LANE_R1,
    LineCache,
    LineSpec,
    PcmClip,
    RateLimitCounter,
    SarvamSynthesizer,
    SynthesisBucket,
    build_line_cache,
    line_cache_enabled,
    read_wav,
    status_of,
    synths_per_minute,
    write_wav,
)

RATE = 22050

import r1_tts  # noqa: E402


def v4_default(test):
    """Run ``test`` with v4 as the default voice profile (the default until 2026-12-01).

    The test pins the Bulbul v4 set; the default is now the Bulbul v3 two-voice set (``v3duo``).
    """
    return mock.patch.object(r1_tts, "PROFILE_DEFAULT", r1_tts.PROFILE_V4)(test)


class FakeTime:
    """A manual clock whose ``sleep`` advances it, so waits cost nothing and can be read back."""

    def __init__(self) -> None:
        self.now = 1000.0
        self.slept: list[float] = []

    def __call__(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.slept.append(round(seconds, 6))
        self.now += seconds


class RateLimited(Exception):
    def __init__(self, status_code: int = 429) -> None:
        super().__init__(f"status {status_code}")
        self.status_code = status_code


def clip(seconds: float = 0.1, *, rate: int = RATE, channels: int = 1, fill: int = 1) -> PcmClip:
    samples = int(rate * seconds) * channels
    data = bytes([fill % 256, 0]) * samples
    return PcmClip(data, rate, channels)


class FakeSynthesizer:
    """Records every text it is asked for and answers from a script."""

    def __init__(self, *script) -> None:
        self.script = list(script)
        self.texts: list[str] = []
        self.closed = 0

    async def __call__(self, text: str) -> PcmClip:
        self.texts.append(text)
        step = self.script.pop(0) if self.script else clip()
        if isinstance(step, BaseException):
            raise step
        if callable(step):
            return await step()
        return step

    async def aclose(self) -> None:
        self.closed += 1


class Events:
    def __init__(self) -> None:
        self.items: list[tuple] = []

    def __call__(self, kind: str, line_id: str, **detail) -> None:
        self.items.append((kind, line_id, detail))

    def kinds(self) -> list[str]:
        return [item[0] for item in self.items]

    def of(self, kind: str) -> list[tuple]:
        return [item for item in self.items if item[0] == kind]


def make_cache(
    synthesizer,
    *,
    directory: Path | None = None,
    per_minute: int = 600,
    events: Events | None = None,
    counter: RateLimitCounter | None = None,
    time_source: FakeTime | None = None,
    **options,
) -> tuple[LineCache, Events, RateLimitCounter, FakeTime]:
    source = time_source or FakeTime()
    seen = events or Events()
    count = counter or RateLimitCounter()
    bucket = SynthesisBucket(per_minute, burst=100, clock=source, sleep=source.sleep)
    cache = LineCache(
        synthesizer,
        voice={"model": "bulbul:v3", "speaker": "simran", "pace": 1.0, "temperature": 0.8},
        sample_rate=RATE,
        directory=directory,
        bucket=bucket,
        counter=count,
        on_event=seen,
        clock=source,
        jitter=lambda: 0.5,
        **options,
    )
    return cache, seen, count, source


class TestSynthesisBucket(unittest.IsolatedAsyncioTestCase):
    async def test_the_first_synthesis_is_immediate_and_the_rest_are_paced(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(5, clock=source, sleep=source.sleep)  # one start every 12 s
        self.assertEqual(bucket.interval, 12.0)
        await bucket.acquire()
        self.assertEqual(source.slept, [])
        await bucket.acquire()
        await bucket.acquire()
        self.assertEqual(source.slept, [12.0, 12.0])

    async def test_a_minute_never_holds_more_than_the_rate_allows(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(5, clock=source, sleep=source.sleep)
        starts = []
        for _ in range(11):
            await bucket.acquire()
            starts.append(source.now)
        for index, start in enumerate(starts):
            window = [s for s in starts[index:] if s - start < 60.0]
            self.assertLessEqual(len(window), 5)

    async def test_idle_time_refills_only_up_to_the_burst(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(5, burst=2, clock=source, sleep=source.sleep)
        await bucket.acquire()
        await bucket.acquire()
        source.now += 3600  # an hour idle
        await bucket.acquire()
        await bucket.acquire()
        self.assertEqual(source.slept, [])  # two tokens were back
        await bucket.acquire()
        self.assertEqual(source.slept, [12.0])  # but only two

    async def test_a_429_closes_the_bucket_for_the_back_off(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(60, clock=source, sleep=source.sleep)  # 1 s apart
        await bucket.acquire()
        bucket.penalize(30.0)
        await bucket.acquire()
        self.assertGreaterEqual(sum(source.slept), 30.0)

    async def test_a_penalty_never_shortens_a_longer_one(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(60, clock=source, sleep=source.sleep)
        bucket.penalize(40.0)
        bucket.penalize(5.0)
        await bucket.acquire()
        self.assertGreaterEqual(sum(source.slept), 40.0)

    async def test_waiters_are_served_one_at_a_time(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(5, clock=source, sleep=source.sleep)
        order = []

        async def take(name: str) -> None:
            await bucket.acquire()
            order.append((name, source.now))

        await asyncio.gather(take("a"), take("b"), take("c"))
        self.assertEqual([name for name, _ in order], ["a", "b", "c"])
        self.assertEqual([when for _, when in order], [1000.0, 1012.0, 1024.0])

    async def test_a_cancelled_waiter_does_not_wedge_the_bucket(self) -> None:
        source = FakeTime()
        gate = asyncio.Event()

        async def never_wakes(_seconds: float) -> None:
            await gate.wait()

        bucket = SynthesisBucket(5, clock=source, sleep=never_wakes)
        await bucket.acquire()
        waiting = asyncio.ensure_future(bucket.acquire())
        await asyncio.sleep(0.01)
        waiting.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await waiting
        bucket._sleep = source.sleep
        await asyncio.wait_for(bucket.acquire(), 1.0)


class TestRateLimitCounter(unittest.TestCase):
    def test_429s_are_counted_by_lane_and_component(self) -> None:
        counter = RateLimitCounter()
        self.assertEqual(counter.record("r1", "tts"), 1)
        self.assertEqual(counter.record("r1", "tts"), 2)
        self.assertEqual(counter.record("r1", "llm"), 1)
        self.assertEqual(counter.record("phone", "tts"), 1)
        self.assertEqual(counter.count("r1"), 3)
        self.assertEqual(counter.count("r1", "tts"), 2)
        self.assertEqual(counter.count("phone"), 1)
        self.assertEqual(counter.count("nobody"), 0)
        self.assertEqual(
            counter.snapshot(), {"phone": {"tts": 1}, "r1": {"llm": 1, "tts": 2}}
        )

    def test_the_lane_r1_records_under_is_r1(self) -> None:
        self.assertEqual(LANE_R1, "r1")


class TestStatusOf(unittest.TestCase):
    def test_the_status_is_found_directly_and_through_the_cause(self) -> None:
        self.assertEqual(status_of(RateLimited(429)), 429)
        try:
            try:
                raise RateLimited(503)
            except RateLimited as inner:
                raise RuntimeError("wrapped") from inner
        except RuntimeError as outer:
            self.assertEqual(status_of(outer), 503)

    def test_no_status_is_none_and_a_bool_is_not_a_status(self) -> None:
        self.assertIsNone(status_of(RuntimeError("x")))
        self.assertIsNone(status_of(None))
        error = RuntimeError("x")
        error.status_code = True  # type: ignore[attr-defined]
        self.assertIsNone(status_of(error))


class TestPcmClip(unittest.IsolatedAsyncioTestCase):
    def test_a_clip_knows_its_length_and_whether_it_is_well_formed(self) -> None:
        self.assertAlmostEqual(clip(0.5).seconds, 0.5, places=3)
        self.assertTrue(clip(0.5).valid())
        self.assertFalse(PcmClip(b"", RATE).valid())
        self.assertFalse(PcmClip(b"\x00\x00\x00", RATE).valid())  # an odd byte count
        self.assertFalse(PcmClip(b"\x00\x00", 0).valid())
        self.assertFalse(PcmClip(b"\x00\x00", RATE, 3).valid())

    async def test_frames_are_twenty_milliseconds_and_cover_the_clip_exactly(self) -> None:
        built = []

        def make(data, rate, channels, samples):
            built.append((len(data), rate, channels, samples))
            return ("frame", len(data))

        source = clip(0.105)  # 2315 samples: five 441-sample frames and a short tail
        frames = [frame async for frame in source.frames(make)]
        self.assertEqual(len(frames), 6)
        self.assertEqual(built[0], (882, RATE, 1, 441))
        self.assertEqual(built[-1][3], 2315 - 5 * 441)
        self.assertEqual(sum(size for size, *_ in built), len(source.pcm))

    async def test_stereo_samples_are_counted_per_channel(self) -> None:
        built = []

        def make(data, rate, channels, samples):
            built.append((len(data), samples))
            return None

        source = clip(0.02, channels=2)
        _ = [frame async for frame in source.frames(make)]
        self.assertEqual(built, [(len(source.pcm), len(source.pcm) // 4)])

    @staticmethod
    async def consumed_by_turn(
        source: PcmClip, **options
    ) -> tuple[list[tuple[int, float, bytes]], dict[int, int], float]:
        """Consume ``source`` as the SDK does (no await of its own) while a ticker counts turns.

        Returns every frame's ``(turn, loop time it was built, data)``, the number of frames built
        in each loop turn (what the SDK gets to work through in one step) and the wall time the
        whole clip took.  ``options`` go to ``frames``.
        """
        turns = 0
        loop = asyncio.get_running_loop()

        async def ticker() -> None:
            nonlocal turns
            while True:
                turns += 1
                await asyncio.sleep(0)

        built: list[tuple[int, float, bytes]] = []

        def make(data, rate, channels, samples):
            built.append((turns, loop.time(), data))
            return None

        task = asyncio.ensure_future(ticker())
        await asyncio.sleep(0)
        started = time.monotonic()
        try:
            _ = [frame async for frame in source.frames(make, **options)]
        finally:
            task.cancel()
        elapsed = time.monotonic() - started
        per_turn: dict[int, int] = {}
        for turn, _t, _data in built:
            per_turn[turn] = per_turn.get(turn, 0) + 1
        return built, per_turn, elapsed

    async def test_a_long_clip_hands_the_event_loop_back_every_few_frames(self) -> None:
        """The 10-29 regression: the 36 s L-TRANSITION went to the SDK in ONE loop step (all 1808
        frames), whose per-frame work then blocked the loop and stopped the recording's video.
        Unpaced here (``speed=0``), so this is the cut into steps alone, at its densest."""
        source = clip(36.15)  # L-TRANSITION's length, at the cache's 22050 Hz
        built, per_turn, elapsed = await self.consumed_by_turn(source, speed=0)
        self.assertEqual(len(built), 1808)
        self.assertLessEqual(max(per_turn.values()), r1_linecache.FRAME_YIELD_EVERY)
        self.assertEqual(b"".join(data for _turn, _t, data in built), source.pcm)  # the same audio
        self.assertLess(elapsed, 5.0)  # speed 0: no pacing at all

    async def test_a_clip_goes_out_at_a_bounded_rate(self) -> None:
        """The first ``FRAME_LEAD_SEC`` at once, then never more than ``FRAME_SPEED`` times real
        time.  Unpaced (cut into steps only), the SDK's per-frame work on the 36 s transition was
        one back-to-back burst that saturated the loop until the whole line was handed over, and
        the recorder's VAD guard (``cpu_vad_slow``, which times inference ON the loop) gave the
        picture up there instead of the lag probe."""
        lead, speed = r1_linecache.FRAME_LEAD_SEC, r1_linecache.FRAME_SPEED
        seconds = 5.0
        source = clip(seconds)
        built, per_turn, elapsed = await self.consumed_by_turn(source)
        self.assertEqual(b"".join(data for _turn, _t, data in built), source.pcm)
        self.assertLessEqual(max(per_turn.values()), r1_linecache.FRAME_YIELD_EVERY)
        # A timer may fire up to the loop clock's resolution early (15.6 ms on Windows).
        early = time.get_clock_info("monotonic").resolution + 0.002
        first = built[0][1]
        bytes_per_second = 2.0 * RATE
        offset = 0
        for index, (_turn, t, data) in enumerate(built):
            starts_at = offset / bytes_per_second  # audio seconds already out before this frame
            self.assertLessEqual(starts_at, lead + speed * (t - first + early), f"frame {index}")
            if starts_at <= lead:
                self.assertLess(t - first, 0.25, f"frame {index} is in the lead: it goes at once")
            offset += len(data)
        last_starts_at = (offset - len(built[-1][2])) / bytes_per_second
        self.assertGreaterEqual(elapsed, (last_starts_at - lead) / speed - early)
        self.assertLess(elapsed, 3.0)
        # The trade the defaults make on the transition line (36.15 s): its audio input ends in
        # its first quarter (the live captions learn the line's rate then; real time: in its last
        # second), and the SDK's work on it is spread over more than five VAD metric batches.
        hand_over = (36.15 - lead) / speed
        self.assertLess(hand_over, 36.15 / 4)
        self.assertGreater(hand_over, 5.0)

    async def test_a_clip_without_a_rate_is_not_paced_and_does_not_raise(self) -> None:
        """The cache never plays one (``valid()`` rejects it); the pacing must not divide by it."""
        built: list[int] = []
        source = PcmClip(b"\x01\x00" * 30, 0)
        _ = [frame async for frame in source.frames(lambda d, r, c, s: built.append(s))]
        self.assertEqual(sum(built), 30)

    async def test_a_short_clip_goes_out_whole_in_one_step(self) -> None:
        built, per_turn, _elapsed = await self.consumed_by_turn(clip(0.2))  # 10 frames: one piece
        self.assertEqual(len(built), r1_linecache.FRAME_YIELD_EVERY)
        self.assertEqual(len(per_turn), 1)

    async def test_cancelling_a_clip_mid_way_ends_it_cleanly(self) -> None:
        """What an interruption or a closed session does to the SDK's forwarding task."""
        built: list[int] = []
        frames = clip(2.0).frames(lambda data, rate, channels, samples: built.append(samples))

        async def forward() -> None:  # the SDK's _audio_forwarding_task, reduced
            try:
                async for _frame in frames:
                    pass
            finally:
                await frames.aclose()

        task = asyncio.ensure_future(forward())
        await asyncio.sleep(0)  # the task runs up to its first hand-back
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(0 < len(built) < 100, len(built))  # stopped mid-clip
        count = len(built)
        await asyncio.sleep(0.01)
        self.assertEqual(len(built), count)  # nothing more is built
        with self.assertRaises(StopAsyncIteration):
            await frames.__anext__()

    async def test_cancelling_a_clip_while_it_waits_for_its_rate_ends_it_cleanly(self) -> None:
        """Past the lead the clip spends most of its time waiting for its rate: a barge-in or a
        closed session lands in that wait, and the generator ends there."""
        built: list[int] = []
        source = clip(10.0)  # 500 frames: 50 in the lead, the rest over about 2.25 s
        frames = source.frames(lambda data, rate, channels, samples: built.append(samples))

        async def forward() -> None:
            try:
                async for _frame in frames:
                    pass
            finally:
                await frames.aclose()

        lead_frames = int(r1_linecache.FRAME_LEAD_SEC * 1000 / r1_linecache.FRAME_MS)
        task = asyncio.ensure_future(forward())
        deadline = time.monotonic() + 5.0
        while len(built) <= lead_frames + 5 and time.monotonic() < deadline:
            await asyncio.sleep(0.01)
        self.assertGreater(len(built), lead_frames + 5)  # paced now, not in the lead
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        count = len(built)
        self.assertLess(count, 400)  # stopped mid-clip
        await asyncio.sleep(0.1)  # longer than any one wait at four times real time
        self.assertEqual(len(built), count)  # nothing more is built
        with self.assertRaises(StopAsyncIteration):
            await frames.__anext__()


class TestWavFiles(unittest.TestCase):
    def setUp(self) -> None:
        self._directory = tempfile.TemporaryDirectory()
        self.addCleanup(self._directory.cleanup)
        self.directory = Path(self._directory.name)

    def test_a_clip_round_trips(self) -> None:
        source = clip(0.25, fill=7)
        path = self.directory / "nested" / "a.wav"
        write_wav(path, source)
        self.assertEqual(read_wav(path, RATE, 1, 90.0), source)
        self.assertEqual([p.name for p in path.parent.iterdir()], ["a.wav"])  # no temp file left

    def test_a_clip_in_another_format_is_refused(self) -> None:
        path = self.directory / "a.wav"
        write_wav(path, clip(0.25))
        self.assertIsNone(read_wav(path, 16000, 1, 90.0))  # another sample rate
        self.assertIsNone(read_wav(path, RATE, 2, 90.0))  # another channel count

    def test_a_clip_longer_than_the_bound_is_refused(self) -> None:
        path = self.directory / "a.wav"
        write_wav(path, clip(2.0))
        self.assertIsNone(read_wav(path, RATE, 1, 1.0))

    def test_garbage_and_truncated_files_are_refused(self) -> None:
        garbage = self.directory / "garbage.wav"
        garbage.write_bytes(b"not a wav file at all")
        self.assertIsNone(read_wav(garbage, RATE, 1, 90.0))
        empty = self.directory / "empty.wav"
        empty.write_bytes(b"")
        self.assertIsNone(read_wav(empty, RATE, 1, 90.0))
        whole = self.directory / "whole.wav"
        write_wav(whole, clip(0.25))
        truncated = self.directory / "truncated.wav"
        truncated.write_bytes(whole.read_bytes()[:-500])
        self.assertIsNone(read_wav(truncated, RATE, 1, 90.0))

    def test_eight_bit_audio_is_refused(self) -> None:
        path = self.directory / "eight.wav"
        with wave.open(str(path), "wb") as handle:
            handle.setnchannels(1)
            handle.setsampwidth(1)
            handle.setframerate(RATE)
            handle.writeframes(b"\x80" * 1000)
        self.assertIsNone(read_wav(path, RATE, 1, 90.0))


class TestLineCacheWarm(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._directory = tempfile.TemporaryDirectory()
        self.addCleanup(self._directory.cleanup)
        self.directory = Path(self._directory.name)

    SPECS = (
        LineSpec("L-EXIT", "Let's pause the role-play here.", True),
        LineSpec("L-CLOSE", "Thank you for your time today, Asha.", False),
    )

    async def test_lines_are_synthesised_in_order_and_found_by_their_exact_text(self) -> None:
        synth = FakeSynthesizer()
        cache, events, _, _ = make_cache(synth, directory=self.directory)
        self.assertIsNone(cache.lookup(self.SPECS[0].text))
        stats = await cache.warm(self.SPECS)
        self.assertEqual(synth.texts, [spec.text for spec in self.SPECS])
        self.assertEqual(stats, {"memory": 0, "disk": 0, "synthesized": 2, "failed": 0})
        for spec in self.SPECS:
            self.assertIsNotNone(cache.lookup(spec.text))
        self.assertIsNone(cache.lookup(self.SPECS[0].text + " "))  # exact text only
        self.assertEqual(events.kinds(), ["synth_ok", "synth_ok", "warm_done"])
        self.assertEqual(events.of("warm_done")[0][2]["count"], 2)
        self.assertEqual(cache.size, 2)

    async def test_interviewer_personas_have_distinct_cache_keys(self) -> None:
        import r1_script

        cache, *_ = make_cache(FakeSynthesizer(), directory=self.directory)
        with mock.patch.dict(os.environ, {"R1_INTERVIEWER_DEX": "1"}):
            lexy = r1_script.line("L-OPEN-HI", first_name="Asha")
        with mock.patch.dict(os.environ, {"R1_INTERVIEWER_DEX": "1", "R1_INTERVIEWER_LEXY": "0"}):
            dex = r1_script.line("L-OPEN-HI", first_name="Asha")
        with mock.patch.dict(os.environ, {"R1_INTERVIEWER_DEX": "0"}):
            christy = r1_script.line("L-OPEN-HI", first_name="Asha")
        self.assertEqual(len({cache.key(lexy), cache.key(dex), cache.key(christy)}), 3)

    @v4_default
    async def test_persona_voice_separates_disk_cache(self) -> None:
        import r1_script
        import r1_tts

        with mock.patch.dict(os.environ, {"R1_INTERVIEWER_DEX": "0"}, clear=True):
            christy_text = r1_script.line("L-MUTE")
            christy_voice = r1_tts.r1_voice_set().interviewer
        with mock.patch.dict(os.environ, {"R1_INTERVIEWER_DEX": "1", "R1_INTERVIEWER_LEXY": "0"},
                             clear=True):
            dex_text = r1_script.line("L-MUTE")
            dex_voice = r1_tts.r1_voice_set().interviewer
        old = LineCache(FakeSynthesizer(), voice=christy_voice, sample_rate=RATE,
                        directory=self.directory)
        synth = FakeSynthesizer()
        new = LineCache(synth, voice=dex_voice, sample_rate=RATE, directory=self.directory)
        self.assertNotEqual(old.key(christy_text), new.key(dex_text))
        text = "Synthetic name-free line."
        self.assertNotEqual(old.key(text), new.key(text))
        await old.warm((LineSpec("L-TEST", text, True),))
        self.assertFalse((self.directory / f"{new.key(text)}.wav").exists())
        stats = await new.warm((LineSpec("L-TEST", text, True),))
        self.assertEqual(stats["disk"], 0)
        self.assertEqual(synth.texts, [text])

    async def test_only_a_candidate_free_line_is_written_to_disk(self) -> None:
        cache, *_ = make_cache(FakeSynthesizer(), directory=self.directory)
        await cache.warm(self.SPECS)
        files = sorted(self.directory.glob("*.wav"))
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0].name, f"{cache.key(self.SPECS[0].text)}.wav")
        self.assertFalse((self.directory / f"{cache.key(self.SPECS[1].text)}.wav").exists())

    async def test_a_second_machine_run_reads_the_disk_instead_of_synthesising(self) -> None:
        first, *_ = make_cache(FakeSynthesizer(), directory=self.directory)
        await first.warm(self.SPECS)
        synth = FakeSynthesizer()
        second, events, _, _ = make_cache(synth, directory=self.directory)
        stats = await second.warm(self.SPECS)
        self.assertEqual(synth.texts, [self.SPECS[1].text])  # only the named line again
        self.assertEqual(stats["disk"], 1)
        self.assertEqual(events.kinds(), ["disk_hit", "synth_ok", "warm_done"])
        self.assertEqual(second.lookup(self.SPECS[0].text), first.lookup(self.SPECS[0].text))

    async def test_a_line_already_warm_is_not_synthesised_twice(self) -> None:
        synth = FakeSynthesizer()
        cache, *_ = make_cache(synth, directory=self.directory)
        await cache.warm(self.SPECS)
        stats = await cache.warm(self.SPECS)
        self.assertEqual(stats["memory"], 2)
        self.assertEqual(len(synth.texts), 2)

    async def test_the_key_depends_on_the_text_and_on_the_voice(self) -> None:
        cache, *_ = make_cache(FakeSynthesizer())
        other = LineCache(
            FakeSynthesizer(),
            voice={"model": "bulbul:v3", "speaker": "shubh", "pace": 1.0, "temperature": 0.8},
            sample_rate=RATE,
        )
        rate = LineCache(
            FakeSynthesizer(),
            voice={"model": "bulbul:v3", "speaker": "simran", "pace": 1.0, "temperature": 0.8},
            sample_rate=16000,
        )
        self.assertEqual(cache.key("a line"), cache.key("a line"))
        self.assertNotEqual(cache.key("a line"), cache.key("another line"))
        self.assertNotEqual(cache.key("a line"), other.key("a line"))
        self.assertNotEqual(cache.key("a line"), rate.key("a line"))

    async def test_a_corrupt_file_is_a_miss_that_is_removed_and_rebuilt(self) -> None:
        cache, events, _, _ = make_cache(FakeSynthesizer(), directory=self.directory)
        path = self.directory / f"{cache.key(self.SPECS[0].text)}.wav"
        path.write_bytes(b"corrupt")
        synth = FakeSynthesizer()
        rebuilt, events, _, _ = make_cache(synth, directory=self.directory)
        await rebuilt.warm(self.SPECS[:1])
        self.assertEqual(events.kinds(), ["disk_corrupt", "synth_ok", "warm_done"])
        self.assertEqual(synth.texts, [self.SPECS[0].text])
        self.assertIsNotNone(read_wav(path, RATE, 1, 90.0))  # the rebuilt clip replaced it

    async def test_a_disk_that_cannot_be_written_still_serves_the_clip_from_memory(self) -> None:
        blocker = self.directory / "not-a-directory"
        blocker.write_bytes(b"a file where the cache directory should be")
        cache, events, _, _ = make_cache(FakeSynthesizer(), directory=blocker / "cache")
        await cache.warm(self.SPECS[:1])
        self.assertIsNotNone(cache.lookup(self.SPECS[0].text))
        self.assertEqual(events.of("disk_write_failed")[0][2]["error"][-5:], "Error")

    async def test_a_full_cache_directory_stops_writing_but_not_serving(self) -> None:
        for number in range(3):
            write_wav(self.directory / f"old{number}.wav", clip(0.05))
        cache, events, _, _ = make_cache(
            FakeSynthesizer(), directory=self.directory, max_files=3
        )
        await cache.warm(self.SPECS[:1])
        self.assertIn("disk_full", events.kinds())
        self.assertIsNotNone(cache.lookup(self.SPECS[0].text))
        self.assertEqual(len(list(self.directory.glob("*.wav"))), 3)

    async def test_without_a_directory_nothing_touches_the_disk(self) -> None:
        cache, events, _, _ = make_cache(FakeSynthesizer(), directory=None)
        await cache.warm(self.SPECS)
        self.assertEqual(events.kinds(), ["synth_ok", "synth_ok", "warm_done"])

    async def test_a_clip_in_the_wrong_format_or_too_long_is_rejected(self) -> None:
        wrong_rate = clip(0.1, rate=16000)
        too_long = clip(2.0)
        empty = PcmClip(b"", RATE)
        cache, events, _, _ = make_cache(
            FakeSynthesizer(wrong_rate, too_long, empty, clip()),
            directory=self.directory,
            max_clip_seconds=1.0,
        )
        specs = [LineSpec(f"L-{n}", f"line number {n}", True) for n in range(4)]
        stats = await cache.warm(specs[:3])
        self.assertEqual(stats["failed"], 3)
        self.assertEqual(events.kinds().count("clip_rejected"), 3)
        for spec in specs[:3]:
            self.assertIsNone(cache.lookup(spec.text))

    async def test_a_slow_synthesis_times_out_and_is_only_a_miss(self) -> None:
        async def hangs() -> PcmClip:
            await asyncio.Event().wait()
            return clip()

        cache, events, _, _ = make_cache(
            FakeSynthesizer(hangs), directory=self.directory, synth_timeout=0.01
        )
        stats = await cache.warm(self.SPECS[:1])
        self.assertEqual(stats["failed"], 1)
        self.assertEqual(events.of("synth_failed")[0][2]["error"], "TimeoutError")

    async def test_a_failing_synthesis_is_a_miss_and_the_next_line_still_runs(self) -> None:
        synth = FakeSynthesizer(RuntimeError("provider is down"))
        cache, events, _, _ = make_cache(synth, directory=self.directory)
        stats = await cache.warm(self.SPECS)
        self.assertEqual((stats["failed"], stats["synthesized"]), (1, 1))
        self.assertEqual(events.of("synth_failed")[0][2]["error"], "RuntimeError")
        self.assertIsNone(cache.lookup(self.SPECS[0].text))
        self.assertIsNotNone(cache.lookup(self.SPECS[1].text))

    async def test_three_failures_in_a_row_abort_the_warm_up(self) -> None:
        synth = FakeSynthesizer(*[RuntimeError("down")] * 5)
        cache, events, _, _ = make_cache(synth, directory=self.directory)
        specs = [LineSpec(f"L-{n}", f"line number {n}", True) for n in range(5)]
        await cache.warm(specs)
        self.assertEqual(len(synth.texts), 3)
        self.assertIn("warm_aborted", events.kinds())

    async def test_a_success_resets_the_run_of_failures(self) -> None:
        synth = FakeSynthesizer(
            RuntimeError("x"), RuntimeError("x"), clip(), RuntimeError("x"), RuntimeError("x"), clip()
        )
        cache, events, _, _ = make_cache(synth, directory=self.directory)
        specs = [LineSpec(f"L-{n}", f"line number {n}", True) for n in range(6)]
        stats = await cache.warm(specs)
        self.assertEqual((stats["failed"], stats["synthesized"]), (4, 2))
        self.assertNotIn("warm_aborted", events.kinds())

    async def test_cancelling_the_warm_up_is_not_swallowed(self) -> None:
        gate = asyncio.Event()

        async def blocks() -> PcmClip:
            await gate.wait()
            return clip()

        cache, *_ = make_cache(FakeSynthesizer(blocks), directory=self.directory)
        task = asyncio.ensure_future(cache.warm(self.SPECS))
        await asyncio.sleep(0.01)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task

    async def test_a_broken_event_sink_never_disturbs_the_cache(self) -> None:
        def broken(*_args, **_kwargs) -> None:
            raise RuntimeError("sink bug")

        cache, *_ = make_cache(FakeSynthesizer(), directory=self.directory)
        cache.listen(broken)
        await cache.warm(self.SPECS)
        self.assertEqual(cache.size, 2)

    async def test_an_empty_cache_is_still_truthy(self) -> None:
        # Callers test ``is not None``; a cache that defined ``__len__`` would read as False
        # until its first line was warm and be silently skipped by any ``if cache:``.
        cache, *_ = make_cache(FakeSynthesizer())
        self.assertEqual(cache.size, 0)
        self.assertTrue(cache)

    async def test_closing_the_cache_closes_the_synthesizer(self) -> None:
        synth = FakeSynthesizer()
        cache, *_ = make_cache(synth)
        await cache.aclose()
        self.assertEqual(synth.closed, 1)


class TestRateLimitedSynthesis(unittest.IsolatedAsyncioTestCase):
    SPEC = LineSpec("L-EXIT", "Let's pause the role-play here.", False)

    async def test_a_429_is_counted_backed_off_and_retried(self) -> None:
        synth = FakeSynthesizer(RateLimited(429), clip())
        cache, events, counter, source = make_cache(synth, per_minute=60)
        stats = await cache.warm([self.SPEC])
        self.assertEqual(stats["synthesized"], 1)
        self.assertEqual(len(synth.texts), 2)
        self.assertEqual(counter.count(LANE_R1, "tts"), 1)
        limited = events.of("rate_limited")
        self.assertEqual(len(limited), 1)
        self.assertEqual(limited[0][2]["count"], 1)
        # attempt 0: base 5 s * (0.5 + jitter 0.5) = 5 s of back-off before the retry.
        self.assertEqual(limited[0][2]["seconds"], 5.0)
        self.assertGreaterEqual(sum(source.slept), 5.0)

    async def test_the_back_off_grows_and_is_capped(self) -> None:
        cache, *_ = make_cache(FakeSynthesizer())
        self.assertEqual([cache._backoff(n) for n in range(5)], [5.0, 10.0, 20.0, 40.0, 60.0])

    async def test_three_429s_give_up_on_the_line_and_all_three_are_counted(self) -> None:
        synth = FakeSynthesizer(RateLimited(), RateLimited(), RateLimited())
        cache, events, counter, _ = make_cache(synth, per_minute=60)
        stats = await cache.warm([self.SPEC])
        self.assertEqual(stats["failed"], 1)
        self.assertEqual(counter.count(LANE_R1, "tts"), 3)
        self.assertEqual(events.kinds().count("rate_limited"), 3)
        self.assertIn("gave_up", events.kinds())
        self.assertIsNone(cache.lookup(self.SPEC.text))

    async def test_another_status_is_a_failure_not_a_429(self) -> None:
        synth = FakeSynthesizer(RateLimited(500))
        cache, events, counter, _ = make_cache(synth)
        await cache.warm([self.SPEC])
        self.assertEqual(counter.count(LANE_R1), 0)
        self.assertEqual(events.kinds()[0], "synth_failed")

    async def test_the_counter_can_be_shared_across_caches(self) -> None:
        counter = RateLimitCounter()
        for _ in range(2):
            cache, *_ = make_cache(FakeSynthesizer(RateLimited(), clip()), counter=counter)
            await cache.warm([self.SPEC])
        self.assertEqual(counter.count(LANE_R1, "tts"), 2)

    async def test_a_penalty_slows_the_lines_that_follow(self) -> None:
        synth = FakeSynthesizer(RateLimited(), clip(), clip())
        cache, _, _, source = make_cache(synth, per_minute=60)
        await cache.warm([LineSpec("A", "line a", False), LineSpec("B", "line b", False)])
        self.assertGreaterEqual(sum(source.slept), 5.0)


class TestSarvamSynthesizer(unittest.IsolatedAsyncioTestCase):
    async def test_a_line_is_collected_into_one_clip_from_its_own_tts(self) -> None:
        frame = SimpleNamespace(data=memoryview(bytearray(b"\x01\x00" * 100)).cast("h"), sample_rate=RATE, num_channels=1)
        built = []

        class FakeStream:
            closed = 0

            async def collect(self):
                return frame

            async def aclose(self):
                FakeStream.closed += 1

        class FakeTts:
            closed = 0

            def synthesize(self, text, **kwargs):
                built.append((text, kwargs))
                return FakeStream()

            async def aclose(self):
                FakeTts.closed += 1

        synthesizer = SarvamSynthesizer(
            {"model": "bulbul:v3"}, factory=lambda kwargs: built.append(kwargs) or FakeTts()
        )
        result = await synthesizer("Hello there.")
        self.assertEqual(result, PcmClip(b"\x01\x00" * 100, RATE, 1))
        self.assertEqual(built[0], {"model": "bulbul:v3"})  # the voice settings reached the TTS
        self.assertEqual(built[1][0], "Hello there.")
        self.assertEqual(FakeStream.closed, 1)
        await synthesizer("Again.")
        self.assertEqual(len([b for b in built if isinstance(b, dict)]), 1)  # built once
        await synthesizer.aclose()
        self.assertEqual(FakeTts.closed, 1)

    async def test_a_failed_synthesis_still_closes_the_stream_and_raises(self) -> None:
        class FakeStream:
            closed = 0

            async def collect(self):
                raise RateLimited(429)

            async def aclose(self):
                FakeStream.closed += 1

        class FakeTts:
            def synthesize(self, text, **kwargs):
                return FakeStream()

        synthesizer = SarvamSynthesizer({}, factory=lambda kwargs: FakeTts())
        with self.assertRaises(RateLimited):
            await synthesizer("x")
        self.assertEqual(FakeStream.closed, 1)


class TestBuildLineCache(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in ("R1_LINE_CACHE", "R1_SYNTH_PER_MIN", "SARVAM_TTS_VOICE", "SARVAM_TTS_MODEL"):
            os.environ.pop(key, None)

    @staticmethod
    def session(rate=RATE, channels=1):
        return SimpleNamespace(tts=SimpleNamespace(sample_rate=rate, num_channels=channels))

    def factory(self, kwargs):
        self.seen = dict(kwargs)
        return FakeSynthesizer()

    def test_a_session_with_a_real_tts_gets_a_cache_in_its_audio_format(self) -> None:
        cache = build_line_cache(self.session(24000, 1), synthesizer_factory=self.factory)
        self.assertIsNotNone(cache)
        self.assertEqual((cache.sample_rate, cache.channels), (24000, 1))
        self.assertEqual(
            self.seen, {"model": "bulbul:v3", "speaker": "simran", "pace": 1.0, "temperature": 0.8}
        )

    def test_the_cache_is_off_when_the_switch_says_so(self) -> None:
        for value in ("off", "OFF", " 0 ", "false", "no"):
            with self.subTest(value=value):
                os.environ["R1_LINE_CACHE"] = value
                self.assertFalse(line_cache_enabled())
                self.assertIsNone(build_line_cache(self.session(), synthesizer_factory=self.factory))
        for value in ("on", "", "yes", "anything"):
            with self.subTest(value=value):
                os.environ["R1_LINE_CACHE"] = value
                self.assertTrue(line_cache_enabled())

    def test_a_session_without_a_tts_format_gets_no_cache(self) -> None:
        for session in (
            SimpleNamespace(),
            SimpleNamespace(tts=None),
            SimpleNamespace(tts=SimpleNamespace()),
            self.session(rate="22050"),
            self.session(rate=True),
            self.session(channels=None),
        ):
            with self.subTest(session=session):
                self.assertIsNone(build_line_cache(session, synthesizer_factory=self.factory))

    def test_the_request_budget_is_bounded(self) -> None:
        self.assertEqual(synths_per_minute(), 5)
        for raw, expected in {"12": 12, "0": 1, "-3": 1, "999": 30, "x": 5, "": 5, "1.5": 5}.items():
            with self.subTest(raw=raw):
                os.environ["R1_SYNTH_PER_MIN"] = raw
                self.assertEqual(synths_per_minute(), expected)


V3 = {"model": "bulbul:v3", "speaker": "simran", "pace": 1.0, "temperature": 0.8}
V4_LEXY = {"model": "bulbul:v4-flash", "speaker": "simran_en_conversation", "pace": 1.0}
V4_DEX = {"model": "bulbul:v4-flash", "speaker": "deven_en_conversation", "pace": 1.0}
V4_CHRISTY = {"model": "bulbul:v4-flash", "speaker": "simran_en_customer", "pace": 1.0}
V4_LEARNER = {"model": "bulbul:v4-flash", "speaker": "zarina_en_conversation", "pace": 1.0}
# Today's single-voice key of this text at 22050 Hz mono, computed with the cache before it
# had voices (2026-10-30).  Under v3 the two-voice cache must keep it byte for byte, or every
# machine would re-synthesise its disk cache on the deploy.
GOLDEN_TEXT = "Let's pause the role-play here."
GOLDEN_V3_DIGEST = "638766b0ce03a2a27f02e11c702f719ed4fd69ba"


def two_voice_cache(learner, christy, **options):
    source = FakeTime()
    events = Events()
    bucket = options.pop("bucket", None) or SynthesisBucket(
        600, burst=100, clock=source, sleep=source.sleep
    )
    cache = LineCache(
        christy,
        voice=V4_CHRISTY,
        voices={"interviewer": V4_CHRISTY, "learner": V4_LEARNER},
        synthesizers={"interviewer": christy, "learner": learner},
        sample_rate=RATE,
        bucket=bucket,
        counter=RateLimitCounter(),
        on_event=events,
        clock=source,
        jitter=lambda: 0.5,
        **options,
    )
    return cache, events, source


class TestVoices(unittest.IsolatedAsyncioTestCase):
    """Each line is keyed and synthesised in its own voice (owner decision 2026-10-30)."""

    async def test_in_v3_both_voices_share_todays_key(self) -> None:
        cache = LineCache(FakeSynthesizer(), voice=V3, sample_rate=RATE)
        self.assertEqual(cache.key(GOLDEN_TEXT), GOLDEN_V3_DIGEST)
        self.assertEqual(cache.key(GOLDEN_TEXT, "learner"), GOLDEN_V3_DIGEST)
        self.assertEqual(cache.key(GOLDEN_TEXT, "interviewer"), GOLDEN_V3_DIGEST)
        # What build_line_cache makes of a plain (v3) session TTS keys the same.
        with mock.patch.dict(os.environ, {}, clear=False):
            for key in ("SARVAM_TTS_MODEL", "SARVAM_TTS_VOICE", "R1_LINE_CACHE"):
                os.environ.pop(key, None)
            built = build_line_cache(
                SimpleNamespace(tts=SimpleNamespace(sample_rate=RATE, num_channels=1)),
                synthesizer_factory=lambda _kwargs: FakeSynthesizer(),
            )
        self.assertEqual(built.key(GOLDEN_TEXT, "learner"), GOLDEN_V3_DIGEST)
        # LineSpec keeps its positional shape; the voice defaults to the interviewer.
        self.assertEqual(LineSpec("L-EXIT", "text", True).voice, "interviewer")

    async def test_a_learner_line_is_keyed_and_synthesised_in_the_learner_voice(self) -> None:
        learner, christy = FakeSynthesizer(), FakeSynthesizer()
        cache, _, _ = two_voice_cache(learner, christy)
        text = "Hello? Who is this?"
        self.assertNotEqual(cache.key(text, "learner"), cache.key(text, "interviewer"))
        await cache.warm([LineSpec("L-PICKUP", text, True, voice="learner")])
        self.assertEqual(learner.texts, [text])
        self.assertEqual(christy.texts, [])
        self.assertIsNotNone(cache.lookup(text, "learner"))
        self.assertIsNone(cache.lookup(text, "interviewer"))
        self.assertIsNone(cache.lookup(text))  # the default role is the interviewer
        # An unknown role is the interviewer, so the speech path never raises.
        self.assertEqual(cache.key(text, "narrator"), cache.key(text, "interviewer"))
        await cache.warm([LineSpec("L-X", text, True, voice="narrator")])
        self.assertEqual(christy.texts, [text])
        self.assertIsNotNone(cache.lookup(text, "interviewer"))

    async def test_one_bucket_paces_both_voices(self) -> None:
        source = FakeTime()
        bucket = SynthesisBucket(60, burst=1, clock=source, sleep=source.sleep)
        stamps: list[tuple[str, float]] = []

        def recorder(name):
            async def synth(text: str) -> PcmClip:
                stamps.append((name, source.now))
                return clip()

            return synth

        cache = LineCache(
            recorder("christy"),
            voice=V4_CHRISTY,
            voices={"learner": V4_LEARNER},
            synthesizers={"learner": recorder("learner")},
            sample_rate=RATE,
            bucket=bucket,
            counter=RateLimitCounter(),
            clock=source,
        )
        specs = [
            LineSpec(f"L-{n}", f"line {n}", False, voice="learner" if n % 2 else "interviewer")
            for n in range(4)
        ]
        await cache.warm(specs)
        self.assertEqual([name for name, _ in stamps], ["christy", "learner"] * 2)
        gaps = [later - earlier for (_, earlier), (_, later) in zip(stamps, stamps[1:])]
        self.assertEqual(gaps, [bucket.interval] * 3)  # one interval apart, whatever the voice

    async def test_failures_in_either_voice_count_toward_the_abort(self) -> None:
        learner = FakeSynthesizer(RuntimeError("down"), RuntimeError("down"))
        christy = FakeSynthesizer(RuntimeError("down"), clip())
        cache, events, _ = two_voice_cache(learner, christy)
        specs = [
            LineSpec("L-A", "a", True, voice="learner"),
            LineSpec("L-B", "b", True, voice="interviewer"),
            LineSpec("L-C", "c", True, voice="learner"),
            LineSpec("L-D", "d", True, voice="interviewer"),
        ]
        await cache.warm(specs)
        self.assertEqual(learner.texts, ["a", "c"])
        self.assertEqual(christy.texts, ["b"])  # the third failure in a row stopped the warm-up
        self.assertIn("warm_aborted", events.kinds())

    async def test_closing_closes_each_synthesizer_once(self) -> None:
        learner, christy = FakeSynthesizer(), FakeSynthesizer()
        cache, _, _ = two_voice_cache(learner, christy)
        await cache.aclose()
        self.assertEqual((learner.closed, christy.closed), (1, 1))
        shared = FakeSynthesizer()
        cache = LineCache(shared, voice=V3, sample_rate=RATE)
        await cache.aclose()
        self.assertEqual(shared.closed, 1)


class TestBuildLineCacheVoices(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in ("R1_LINE_CACHE", "R1_TTS_PROFILE", "SARVAM_TTS_VOICE", "SARVAM_TTS_MODEL",
                    "R1_INTERVIEWER_DEX", "R1_INTERVIEWER_LEXY", "R1_TTS_INTERVIEWER_VOICE",
                    "R1_TTS_LEARNER_VOICE"):
            os.environ.pop(key, None)
        self.seen: list[dict] = []

    def factory(self, kwargs):
        self.seen.append(dict(kwargs))
        return FakeSynthesizer()

    @v4_default
    def test_build_line_cache_takes_the_voices_from_the_session_tts(self) -> None:
        import r1_tts

        voices = r1_tts.r1_voice_set()  # v4: R1_TTS_PROFILE is unset
        tts = SimpleNamespace(sample_rate=RATE, num_channels=1, r1_voice_set=voices)
        cache = build_line_cache(SimpleNamespace(tts=tts), synthesizer_factory=self.factory)
        self.assertEqual(self.seen, [V4_LEXY, V4_LEARNER])
        self.assertEqual(
            cache.key("x", "learner"),
            LineCache(FakeSynthesizer(), voice=V4_LEARNER, sample_rate=RATE).key("x"),
        )
        # Dex (R1_INTERVIEWER_LEXY=0): his voice, and the learner's key is unchanged.
        self.seen.clear()
        with mock.patch.dict(os.environ, {"R1_INTERVIEWER_LEXY": "0"}):
            dex_tts = SimpleNamespace(sample_rate=RATE, num_channels=1,
                                      r1_voice_set=r1_tts.r1_voice_set())
            dex_cache = build_line_cache(SimpleNamespace(tts=dex_tts),
                                         synthesizer_factory=self.factory)
        self.assertEqual(self.seen, [V4_DEX, V4_LEARNER])
        self.assertEqual(dex_cache.key("x", "learner"), cache.key("x", "learner"))
        self.assertNotEqual(dex_cache.key("x", "interviewer"), cache.key("x", "interviewer"))
        # A plain TTS is today's voice, even when the environment says v4 (a build fallback).
        self.seen.clear()
        plain = SimpleNamespace(sample_rate=RATE, num_channels=1)
        cache = build_line_cache(SimpleNamespace(tts=plain), synthesizer_factory=self.factory)
        self.assertEqual(self.seen, [V3])
        self.assertEqual(cache.key("x", "learner"), cache.key("x", "interviewer"))
        # Something that only looks like a voice set is ignored too.
        self.seen.clear()
        odd = SimpleNamespace(
            sample_rate=RATE, num_channels=1, r1_voice_set={"learner": V4_LEARNER}
        )
        build_line_cache(SimpleNamespace(tts=odd), synthesizer_factory=self.factory)
        self.assertEqual(self.seen, [V3])

    @v4_default
    def test_a_roopa_clip_is_never_served_for_simran_lexy(self) -> None:
        """Owner 2026-11-30: Lexy moved from Roopa to Simran conversation.  The key holds the
        speaker, so a clip warmed under Roopa (memory or a machine's disk) is another key; the
        R1_TTS_INTERVIEWER_VOICE override gives Roopa's key back byte for byte."""
        import r1_tts

        roopa = {**V4_LEXY, "speaker": "roopa_en_conversational"}
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("R1_TTS_INTERVIEWER_VOICE", None)
            simran = r1_tts.r1_voice_set()
        self.assertEqual(simran.kwargs("interviewer"), V4_LEXY)
        for text in ("Hi, I'm Lexy.", "Thanks, that's everything from me."):
            with self.subTest(text=text):
                new = LineCache(FakeSynthesizer(), voice=V4_LEXY, sample_rate=RATE)
                old = LineCache(FakeSynthesizer(), voice=roopa, sample_rate=RATE)
                self.assertNotEqual(new.key(text), old.key(text))
        with tempfile.TemporaryDirectory() as folder:
            old = LineCache(FakeSynthesizer(), voice=roopa, sample_rate=RATE,
                            directory=Path(folder))
            Path(folder, old.key("Hi, I'm Lexy.") + ".wav").write_bytes(b"RIFF")
            new = LineCache(FakeSynthesizer(), voice=V4_LEXY, sample_rate=RATE,
                            directory=Path(folder))
            self.assertFalse(Path(folder, new.key("Hi, I'm Lexy.") + ".wav").exists())
            self.assertIsNone(new.lookup("Hi, I'm Lexy."))
        with mock.patch.dict(os.environ, {"R1_TTS_INTERVIEWER_VOICE": "roopa_en_conversational"}):
            self.assertEqual(r1_tts.r1_voice_set().kwargs("interviewer"), roopa)

    def test_the_default_cache_builds_two_bulbul_v3_synthesizers(self) -> None:
        """Owner 2026-12-01: Simran and Ritu (Kavya before 2026-12-03) on bulbul:v3 are two
        voices, so two synthesizers and two cache keys for the same line."""
        import r1_tts

        with mock.patch.dict(os.environ, {}, clear=False):
            for key in ("R1_TTS_PROFILE", "R1_TTS_INTERVIEWER_VOICE", "R1_TTS_LEARNER_VOICE"):
                os.environ.pop(key, None)
            voices = r1_tts.r1_voice_set()
        self.assertEqual(voices.profile, "v3duo")
        tts = SimpleNamespace(sample_rate=RATE, num_channels=1, r1_voice_set=voices)
        cache = build_line_cache(SimpleNamespace(tts=tts))
        synths = {role: cache._synthesizers[role] for role in r1_tts.VOICES}
        self.assertIsNot(synths["learner"], synths["interviewer"])
        self.assertEqual(synths["interviewer"]._kwargs, {
            "model": "bulbul:v3", "speaker": "simran", "pace": 1.0, "temperature": 0.8})
        self.assertEqual(synths["learner"]._kwargs, {
            "model": "bulbul:v3", "speaker": "ritu", "pace": 1.0, "temperature": 0.8})
        self.assertNotEqual(cache.key("Hello there.", "interviewer"),
                            cache.key("Hello there.", "learner"))

    @v4_default
    def test_the_v4_cache_builds_two_rest_synthesizers_and_v3_one(self) -> None:
        import r1_tts

        voices = r1_tts.r1_voice_set()
        tts = SimpleNamespace(sample_rate=RATE, num_channels=1, r1_voice_set=voices)
        cache = build_line_cache(SimpleNamespace(tts=tts))
        synths = {role: cache._synthesizers[role] for role in r1_tts.VOICES}
        self.assertIsInstance(synths["learner"], SarvamSynthesizer)
        self.assertIsNot(synths["learner"], synths["interviewer"])
        self.assertEqual(synths["learner"]._kwargs, V4_LEARNER)
        self.assertEqual(synths["interviewer"]._kwargs, V4_LEXY)
        plain = SimpleNamespace(sample_rate=RATE, num_channels=1)
        cache = build_line_cache(SimpleNamespace(tts=plain))
        self.assertIs(cache._synthesizers["learner"], cache._synthesizers["interviewer"])
        self.assertEqual(cache._synthesizers["learner"]._kwargs, V3)


class TestInworldLineCache(unittest.IsolatedAsyncioTestCase):
    """The Inworld TTS-2 set (owner decision 2026-12-13) in the line cache: its own synthesizer,
    its own keys, the same tag and sanitising as a live line."""

    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        for key in ("R1_LINE_CACHE", "R1_TTS_PROFILE", "SARVAM_TTS_VOICE", "SARVAM_TTS_MODEL",
                    "R1_INTERVIEWER_DEX", "R1_INTERVIEWER_LEXY", "R1_TTS_INTERVIEWER_VOICE",
                    "R1_TTS_LEARNER_VOICE", "R1_INWORLD_INTERVIEWER_STYLE",
                    "R1_INWORLD_LEARNER_STYLE", "R1_INWORLD_DELIVERY_MODE"):
            os.environ.pop(key, None)

    def inworld(self):
        with mock.patch.dict(os.environ, {"R1_TTS_PROFILE": "inworld"}):
            return r1_tts.r1_voice_set()

    def cache(self, voices):
        tts = SimpleNamespace(sample_rate=24000, num_channels=1, r1_voice_set=voices)
        return build_line_cache(SimpleNamespace(tts=tts))

    def test_an_inworld_set_gets_two_inworld_synthesizers(self) -> None:
        voices = self.inworld()
        cache = self.cache(voices)
        synths = {role: cache._synthesizers[role] for role in r1_tts.VOICES}
        for role, synth in synths.items():
            with self.subTest(role=role):
                self.assertIsInstance(synth, r1_linecache.InworldSynthesizer)
                self.assertEqual(synth._kwargs, voices.kwargs(role))
        self.assertIsNot(synths["learner"], synths["interviewer"])
        self.assertTrue(r1_linecache.is_inworld_voice(voices.kwargs("learner")))
        self.assertFalse(r1_linecache.is_inworld_voice(r1_tts.r1_voice_set().kwargs("learner")))
        # A Sarvam set is unchanged: Sarvam synthesizers, never the Inworld one.
        duo = self.cache(r1_tts.r1_voice_set())
        for role in r1_tts.VOICES:
            self.assertIs(type(duo._synthesizers[role]), SarvamSynthesizer)

    def test_keys_never_mix_providers_voices_styles_or_modes(self) -> None:
        sarvam_cache = self.cache(r1_tts.r1_voice_set())
        inworld_cache = self.cache(self.inworld())
        with mock.patch.dict(os.environ, {"R1_INWORLD_INTERVIEWER_STYLE": "speak slowly"}):
            styled_cache = self.cache(self.inworld())
        with mock.patch.dict(os.environ, {"R1_INWORLD_DELIVERY_MODE": "CREATIVE"}):
            moded_cache = self.cache(self.inworld())
        with mock.patch.dict(os.environ, {"R1_TTS_INTERVIEWER_VOICE": "Zadia"}):
            voiced_cache = self.cache(self.inworld())
        line = "Thank you. Let us begin."
        keys = [cache.key(line, "interviewer") for cache in
                (sarvam_cache, inworld_cache, styled_cache, moded_cache, voiced_cache)]
        self.assertEqual(len(set(keys)), 5)
        self.assertNotEqual(inworld_cache.key(line, "interviewer"),
                            inworld_cache.key(line, "learner"))
        # Same settings, same key (a restart re-uses the disk clip).
        self.assertEqual(inworld_cache.key(line, "learner"),
                         self.cache(self.inworld()).key(line, "learner"))

    def test_the_sarvam_keys_are_byte_for_byte_unchanged(self) -> None:
        voices = r1_tts.r1_voice_set()
        cache = self.cache(voices)
        import json
        from hashlib import sha256

        from r1_script import line_sha256

        for role in r1_tts.VOICES:
            document = {"v": 1, "text": line_sha256("Hello there."),
                        "voice": voices.kwargs(role), "rate": 24000, "channels": 1}
            expected = sha256(json.dumps(document, sort_keys=True).encode("utf-8")).hexdigest()[:40]
            self.assertEqual(cache.key("Hello there.", role), expected)
        self.assertEqual(r1_linecache.CACHE_VERSION, 1)

    async def test_a_cached_line_is_tagged_and_sanitised_like_a_live_one(self) -> None:
        voices = self.inworld()
        frame = SimpleNamespace(data=memoryview(bytearray(b"\x01\x00" * 100)).cast("h"),
                                sample_rate=24000, num_channels=1)
        sent: list = []
        built: list = []

        class FakeStream:
            async def collect(self):
                return frame

            async def aclose(self):
                pass

        class FakeTts:
            def synthesize(self, text, **kwargs):
                sent.append(text)
                return FakeStream()

        synth = r1_linecache.InworldSynthesizer(
            voices.kwargs("learner"), factory=lambda kwargs: built.append(dict(kwargs)) or FakeTts()
        )
        clip_out = await synth("Hmm, *fine* [laugh] and/or 24/7.")
        self.assertEqual(clip_out, PcmClip(b"\x01\x00" * 100, 24000, 1))
        tag = "[" + r1_tts.INWORLD_DEFAULT_STYLES["learner"] + "]"
        self.assertEqual(sent, [tag + " Hmm, fine laugh and or 24/7."])
        self.assertEqual(built, [voices.kwargs("learner")])

    async def test_the_sarvam_synthesizer_refuses_an_inworld_voice(self) -> None:
        synth = SarvamSynthesizer(self.inworld().kwargs("interviewer"))
        with self.assertRaises(ValueError):
            await synth("Hello.")


class TestModuleSurface(unittest.TestCase):
    def test_the_module_imports_no_phone_session_or_sdk_code_at_import_time(self) -> None:
        tree = ast.parse(Path(r1_linecache.__file__).read_text(encoding="utf-8"))
        top_level = set()
        for node in tree.body:
            if isinstance(node, ast.Import):
                top_level.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom):
                top_level.add((node.module or "").split(".")[0])
        self.assertTrue(top_level.isdisjoint({"phone", "agent", "livekit", "r1_session"}))
        self.assertIn("r1_script", top_level)


if __name__ == "__main__":
    unittest.main()
