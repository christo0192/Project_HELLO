"""The silence behind the inbound pick-up line is cut before the line is played.

While a line that cannot be interrupted plays, the SDK hands silence to the
recogniser instead of the caller's sound. The voice provider ends "Hello? Who's
this?" with up to about a second of silence, so a caller who answered at once
lost the first words, twice on real test calls the whole name.
"""
import sys
import types
import unittest
from unittest import mock

from tests import test_phone_gate as fixtures

agent = fixtures.agent_mod

RATE = 24_000


class Frame:
    """`rtc.AudioFrame` as far as it is used here: 16-bit samples behind `data`.
    A stand-in, because the test image has no `livekit.rtc`."""

    def __init__(self, data, sample_rate, num_channels, samples_per_channel):
        if len(data) != 2 * num_channels * samples_per_channel:
            raise ValueError("data length must be samples_per_channel * num_channels * 2")
        self.data = memoryview(bytes(data)).cast("h")
        self.sample_rate = sample_rate
        self.num_channels = num_channels
        self.samples_per_channel = samples_per_channel


def frame(samples, rate=RATE, channels=1):
    data = b"".join(int(s).to_bytes(2, "little", signed=True) for s in samples)
    return Frame(data, rate, channels, len(samples) // channels)


def tone(sec, level=6000):
    return [level if (i // 40) % 2 else -level for i in range(int(RATE * sec))]


def hush(sec, level=0):
    return [level] * int(RATE * sec)


def chunks(samples, sec=0.05):
    step = int(RATE * sec)
    return [frame(samples[i:i + step]) for i in range(0, len(samples), step)]


def seconds(frames):
    return sum(f.samples_per_channel / f.sample_rate for f in frames)


def joined(frames):
    return b"".join(bytes(memoryview(f.data).cast("B")) for f in frames)


class SilentTail(unittest.TestCase):
    def cut(self, frames):
        rtc = types.SimpleNamespace(AudioFrame=Frame)
        with mock.patch.object(agent, "_log") as log, mock.patch.object(sys.modules["livekit"], "rtc", rtc, create=True):
            out = agent._without_silent_tail(frames)
        self.logged = [c.kwargs for c in log.info.call_args_list]
        return out

    def test_the_silence_behind_the_words_goes(self):
        out = self.cut(chunks(tone(0.9) + hush(1.1)))
        self.assertAlmostEqual(seconds(out), 0.9 + agent.PICKUP_TAIL_KEEP_SEC, delta=0.01)

    def test_every_word_stays_sample_for_sample(self):
        whole = chunks(tone(0.3) + hush(0.35) + tone(0.4) + hush(0.8))
        out = joined(self.cut(whole))
        self.assertEqual(out, joined(whole)[:len(out)])
        self.assertGreaterEqual(len(out), int(RATE * 1.05) * 2)

    def test_a_quiet_hiss_counts_as_silence_and_a_soft_s_does_not(self):
        self.assertLess(seconds(self.cut(chunks(tone(0.5) + hush(1.0, 60)))), 0.75)
        self.assertGreater(seconds(self.cut(chunks(tone(0.5) + tone(0.3, 500) + hush(0.6)))), 0.8)

    def test_a_short_tail_is_left_alone(self):
        whole = chunks(tone(0.6) + hush(0.1))
        self.assertIs(self.cut(whole), whole)
        self.assertEqual(self.logged, [])

    def test_a_clip_without_any_sound_is_left_alone(self):
        whole = chunks(hush(1.0))
        self.assertIs(self.cut(whole), whole)

    def test_anything_unexpected_is_played_as_it_is(self):
        for odd in ([object()], [frame(tone(0.2)), "x"], []):
            self.assertIs(self.cut(odd), odd)
        mixed = [frame(tone(0.2)), frame(hush(0.5), rate=16_000)]
        self.assertIs(self.cut(mixed), mixed)

    def test_only_the_length_is_logged(self):
        self.cut(chunks(tone(0.9) + hush(1.1)))
        self.assertEqual(len(self.logged), 1)
        self.assertEqual(set(self.logged[0]), {"error_type", "error_category", "duration_sec"})
        self.assertEqual(self.logged[0]["error_category"], "pickup_tail_cut")
        self.assertAlmostEqual(self.logged[0]["duration_sec"], 1.1 - agent.PICKUP_TAIL_KEEP_SEC, delta=0.02)


class OnlyThePickupLine(unittest.TestCase):
    def test_the_cut_sits_in_the_pickup_line_and_nowhere_else(self):
        with open(agent.__file__, encoding="utf-8") as src:
            text = src.read()
        self.assertEqual(text.count("_without_silent_tail("), 2)  # its definition and the pick-up line
        self.assertIn("frames = _without_silent_tail(frames)", text)


if __name__ == "__main__":
    unittest.main()
