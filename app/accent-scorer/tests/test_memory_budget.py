"""Pins the decoded-audio caps to the memory sum written in accent_scorer/config.py and to fly.toml.

Raising a cap (or lowering the machine's memory) without redoing that sum fails here on purpose.
"""

from __future__ import annotations

import pathlib
import re

from accent_scorer import config, scorer

HERE = pathlib.Path(__file__).resolve().parent.parent


def machine_memory_gb() -> float:
    text = (HERE / "fly.toml").read_text()
    return int(re.search(r"^\s*memory_mb\s*=\s*(\d+)", text, re.M).group(1)) / 1024


def test_the_caps_are_the_documented_ones():
    assert config.MAX_FILE_AUDIO_S == 1800.0
    assert config.MAX_TOTAL_AUDIO_S == 2400.0
    assert config.MAX_FILE_AUDIO_S <= config.MAX_TOTAL_AUDIO_S
    assert config.MAX_SPEECH_S == 360.0


def test_the_rms_cost_follows_from_the_frozen_loudness_frames():
    # int64 index matrix (RMS_WIN / RMS_HOP entries per sample, 8 bytes) + two float32 copies alive together.
    per_sample = (scorer.RMS_WIN // scorer.RMS_HOP) * (8 + 4 + 4)
    assert per_sample == config.RMS_STEP_BYTES_PER_SAMPLE == 48
    assert config.SAMPLE_RATE == scorer.SR
    # two int16 channels, per-call list + joined copy, plus the VAD's float32 copy of the left channel
    assert config.DECODED_BYTES_PER_SECOND == scorer.SR * (2 * 2 * 2 + 4)


def test_the_estimate_at_the_cap_fits_the_machine_with_room():
    at_cap = config.peak_memory_estimate_gb(config.MAX_TOTAL_AUDIO_S)
    assert 3.7 < at_cap < 3.9                       # the "about 3.8 GB" written in config.py
    assert round(config.RMS_STEP_BYTES_PER_SAMPLE * config.SAMPLE_RATE * config.MAX_TOTAL_AUDIO_S / 1e9, 2) == 1.84
    assert machine_memory_gb() == 8.0
    assert at_cap <= 0.6 * machine_memory_gb()      # at least 40% headroom on the estimate
    # the old 4,800 s cap would not have fitted a 4 GB machine: the RMS step alone was about 3.7 GB
    assert config.RMS_STEP_BYTES_PER_SAMPLE * config.SAMPLE_RATE * 4800 / 1e9 > 3.6
