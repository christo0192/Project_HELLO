"""Independent tests of A1's live lip rule (W-L1) and the shared lip-movement helper.

Written from design-v2 PACKET A1 (W-L1, tests 2 and 5), not from the builder's code. The rule is
fed synthetic voiced flags (32 ms frames) and face samples (5 a second) on one clock.
"""

from __future__ import annotations

import random
from collections.abc import Callable

import pytest

from r1_watch.contracts import IdentityRule
from r1_watch.observations import Face, FaceSample
from r1_watch.rules import LIP_DELTA, LIP_OPEN, LIP_PAIR_MS, LiveLipRule, TimedSample, lips_moving

T0 = 1_765_000_000_000

Pattern = Callable[[int], "float | None"]


def still(_i: int) -> float | None:
    return 0.02


def moving(i: int) -> float | None:
    return 0.14 if i % 2 else 0.02


def ratio(spikes: tuple[int, ...], every: int) -> Pattern:
    """Exactly ``len(spikes) / every`` of the samples count as moving: an opening of 0.09 (above
    ``LIP_OPEN``) among 0.06 (the change, 0.03, is under ``LIP_DELTA``, so only the open sample moves)."""
    assert 0.09 >= LIP_OPEN and abs(0.09 - 0.06) < LIP_DELTA and 0.06 < LIP_OPEN
    return lambda i: 0.09 if (i - 1) % every in spikes else 0.06


def mask(_i: int) -> float | None:
    return None


class Lips:
    def __init__(self, rule: IdentityRule | None = None) -> None:
        self.rule = LiveLipRule(rule or IdentityRule())
        self.t = T0
        self.i = 0
        self.edges: list[tuple[int, str]] = []

    def run(
        self,
        seconds: float,
        lip: Pattern = still,
        *,
        voiced: bool = True,
        faces: int = 1,
        px: float = 250.0,
        excluded: str | None = None,
        camera_on: bool = True,
        video: bool = True,
    ) -> list[tuple[int, str]]:
        start = len(self.edges)
        for k in range(int(round(seconds * 1000 / 32))):
            t = self.t
            self.rule.on_voiced(t, voiced)
            if video and (t - T0) % 200 < 32:
                self.i += 1
                lo = lip(self.i)
                fs = tuple(
                    Face(cx=0.5 if j == 0 else 0.8, cy=0.45, w=0.26, h=0.35, conf=0.95, height_px=px, yaw=0.0, pitch=0.0, lip_open=lo)
                    for j in range(faces)
                )
                self.rule.on_sample(TimedSample(FaceSample(t, fs, True, 1280, 720), faces, excluded))
            if k % 6 == 0:
                edge = self.rule.evaluate(t, camera_on)
                assert edge in (None, "open", "close", "gone")  # words only: the rule makes no flag
                if edge is not None:
                    self.edges.append((t, edge))
            self.t += 32
        return self.edges[start:]


def first(edges: list[tuple[int, str]], word: str) -> int | None:
    return next((t for t, e in edges if e == word), None)


# ── opening ──────────────────────────────────────────────────────────────────────────────────────


def test_six_s_voiced_at_ratio_0_05_opens_without_any_answer_end() -> None:
    lips = Lips()
    edges = lips.run(9, ratio((0,), 20))
    t = first(edges, "open")
    assert t is not None and 6_000 <= t - T0 <= 7_000
    assert lips.rule.word == "still"


def test_less_than_6_s_voiced_never_opens() -> None:
    lips = Lips()
    lips.run(5.5, still)
    lips.run(10, still, voiced=False)
    assert first(lips.edges, "open") is None


@pytest.mark.parametrize("pattern", [ratio((0, 8, 16), 25), ratio((0, 7), 15)])
def test_a_moving_ratio_above_0_10_never_opens(pattern: Pattern) -> None:
    lips = Lips()
    assert first(lips.run(30, pattern), "open") is None


def test_a_face_of_100_px_never_opens() -> None:
    assert first(Lips().run(20, still, px=100.0), "open") is None


def test_a_face_of_120_px_opens() -> None:
    assert first(Lips().run(10, still, px=120.0), "open") is not None


def test_lips_that_cannot_be_measured_never_open() -> None:
    lips = Lips()
    assert first(lips.run(20, mask), "open") is None
    assert lips.rule.word == "unknown"


def test_two_faces_never_open() -> None:
    assert first(Lips().run(20, still, faces=2), "open") is None


@pytest.mark.parametrize("why", ["share", "interviewer"])
def test_share_and_interviewer_moments_are_excluded(why: str) -> None:
    assert first(Lips().run(20, still, excluded=why), "open") is None


def test_listening_in_silence_with_still_lips_never_opens() -> None:
    assert first(Lips().run(60, still, voiced=False), "open") is None


def test_video_that_stops_never_reads_as_still_lips() -> None:
    """Audio runs on, the video stopped after 2 s: the measured share is too small to open."""
    lips = Lips()
    lips.run(2, still)
    assert first(lips.run(20, still, video=False), "open") is None


# ── closing and evidence ─────────────────────────────────────────────────────────────────────────


def test_4_s_at_ratio_0_40_closes_and_not_sooner() -> None:
    lips = Lips()
    lips.run(8, still)
    opened = first(lips.edges, "open")
    assert opened is not None
    after = lips.run(8, ratio((0, 2), 5))
    closed = first(after, "close")
    assert closed is not None
    switch = T0 + 8_000  # the moment the lips started moving
    assert closed - opened >= 4_000  # at least 4 s voiced since the opening
    assert closed - switch <= 5_500
    assert lips.rule.word == "ok"


def test_a_ratio_of_0_30_does_not_close() -> None:
    lips = Lips()
    lips.run(8, still)
    assert first(lips.run(15, ratio((0, 3, 6), 10)), "close") is None
    assert lips.rule.word == "still"


def test_ln_counts_one_per_voiced_still_second_while_open() -> None:
    lips = Lips()
    lips.run(7, still)
    assert lips.rule.open and lips.rule.evidence <= 1
    lips.run(5, still)
    assert 4 <= lips.rule.evidence <= 6
    lips.run(5, still, voiced=False)  # silence adds nothing
    before = lips.rule.evidence
    lips.run(3, still, voiced=False)
    assert lips.rule.evidence == before


def test_the_face_going_closes_with_unknown_and_no_ack() -> None:
    lips = Lips()
    lips.run(8, still)
    assert lips.rule.open
    edges = lips.run(3, still, camera_on=False, video=False)
    assert first(edges, "gone") is not None and first(edges, "close") is None
    assert lips.rule.word == "unknown" and not lips.rule.open


def test_the_face_leaving_the_picture_closes_with_unknown() -> None:
    lips = Lips()
    lips.run(8, still)
    edges = lips.run(4, still, faces=0)
    assert first(edges, "gone") is not None and first(edges, "close") is None
    assert lips.rule.word == "unknown"


def test_each_episode_gets_the_next_number_and_ln_restarts() -> None:
    lips = Lips()
    lips.run(8, still)
    lips.run(8, moving)
    assert lips.rule.episodes == 1 and not lips.rule.open
    lips.run(10, still)
    assert lips.rule.episodes == 2 and lips.rule.open and lips.rule.evidence <= 3


def test_a_fresh_rule_reads_unknown() -> None:
    assert LiveLipRule(IdentityRule()).word == "unknown"


# ── the shared helper (A1 test 2) ────────────────────────────────────────────────────────────────


def _old_inline(t_ms: int, lip_open: float, prev: tuple[int, float] | None) -> bool:
    """``LipMovementRule.on_answer``'s movement test before the extraction (origin/main)."""
    is_moving = lip_open >= LIP_OPEN
    if prev is not None and t_ms - prev[0] <= LIP_PAIR_MS and abs(lip_open - prev[1]) >= LIP_DELTA:
        is_moving = True
    return is_moving


def test_the_extracted_helper_equals_the_old_inline_test() -> None:
    rng = random.Random(1218)
    for _ in range(20_000):
        t = rng.randint(0, 10_000)
        lip = rng.choice([rng.random() * 0.2, LIP_OPEN, LIP_OPEN - 1e-9, 0.0])
        prev = None if rng.random() < 0.2 else (t - rng.choice([0, 200, LIP_PAIR_MS, LIP_PAIR_MS + 1, 5000]), rng.random() * 0.2)
        if prev is not None and rng.random() < 0.1:
            prev = (prev[0], lip + rng.choice([LIP_DELTA, -LIP_DELTA, LIP_DELTA - 1e-9]))
        assert lips_moving(t, lip, prev) == _old_inline(t, lip, prev)
