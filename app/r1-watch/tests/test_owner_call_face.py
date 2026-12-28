"""Independent tests of the face rule after the owner's call of 2026-12-28 (fault 4).

Written from the requirement: between 0.30 and 0.45 nothing is said and nobody is thanked; a real return
(two checks in a row at 0.45 or more) ends the episode; a real swap is found as fast as before; an honest
candidate with ordinary dips is not accused for longer than before.

The scores go through the real hub, one check each 3 seconds, and the word it sends goes through the real
``IdentityEpisodes`` of the voice worker, so the tests see what Lexy would say.  ``Today`` is the rule as
it was before the change, written down here again for the comparison.
"""
from __future__ import annotations

import importlib.util
import random
import statistics
import sys
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from tests.test_identity_a1_hub import face_series, live_hub, plain_hub

PRESENCE = Path(__file__).resolve().parents[2] / "voice-livekit" / "r1_identity_presence.py"
CHECK_S = 3.0
STEP_S = 0.25
LINE_S = 4.0

# The scores of the owner's call: a median each 30 seconds, and the four that were thanked for.
CALL_MEDIANS = [0.63, 0.74, 0.83, 0.81, 0.75, 0.70, 0.32, 0.30, 0.28, 0.32, 0.30, 0.32, 0.30, 0.32]
THANKED = [0.326, 0.325, 0.341, 0.321]
# The swap of 18 December: median 0.21, and 0.707 when the candidate was back.
SWAP = [0.71, 0.68, 0.24, 0.19, 0.22, 0.21, 0.23, 0.17, 0.21, 0.26, 0.20, 0.707, 0.69]


def _presence() -> Any:
    spec = importlib.util.spec_from_file_location("owner_call_identity_presence", PRESENCE)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


ip = _presence()


class Today:
    """Three checks below 0.30 open it, two at 0.30 or more end it."""

    def __init__(self) -> None:
        self.open, self.run = False, 0

    def check(self, sim: float) -> bool:
        turning = sim >= 0.30 if self.open else sim < 0.30
        self.run = self.run + 1 if turning else 0
        if self.run >= (2 if self.open else 3):
            self.open, self.run = not self.open, 0
        return self.open


class Heard:
    """The series through the hub and the worker's episodes: what is flagged, held and said."""

    def __init__(self, sims: list[float], *, seed: int = 1) -> None:
        self.words: list[str] = []
        self.flagged: list[bool] = []
        self.kinds: list[str] = []
        self.lines: list[tuple[float, str]] = []
        self.silent_holds = 0
        hub = live_hub()
        engine = ip.IdentityEpisodes(rng=random.Random(seed))
        now, number, open_, playing, held = 0.0, 0, False, None, False
        for n, sim in enumerate(sims):
            _words, events = face_series(hub, [sim], t=1_000_000 + int(n * CHECK_S * 1000))
            for event in events:
                self.kinds.append(event.kind)
                open_ = event.kind == "start"
                number += open_
            word = hub.face_word() if open_ else "ok"
            self.words.append(word)
            self.flagged.append(open_)
            engine.observe(SimpleNamespace(face=word, voice="unknown", lips="unknown", fe=number, ve=0, le=0,
                                           vn=0, ln=0,
                                           tmpl="locked", modes={"face": "say", "voice": "off", "lips": "off"}), 1, now)
            for _ in range(int(CHECK_S / STEP_S)):
                engine.refresh(now)
                if playing is not None and now >= playing[1]:
                    engine.line_ended(playing[0], now)
                    playing = None
                if playing is None:
                    line = engine.due(now, mode="say", busy=False, quiet_until=0.0)
                    if line is not None:
                        engine.line_started(line, now)
                        self.lines.append((now, line.line))
                        playing = (line, now + LINE_S)
                holding = engine.face_hold_active(now)
                if holding and not held and playing is None:
                    self.silent_holds += 1
                held = holding
                now += STEP_S

    @property
    def said(self) -> Counter:
        return Counter(line for _at, line in self.lines)


def around(medians: list[float], seed: int, spread: float = 0.03, checks: int = 10) -> list[float]:
    rng = random.Random(seed)
    return [min(0.99, max(0.0, rng.gauss(m, spread))) for m in medians for _ in range(checks)]


def test_the_series_of_the_call_one_line_at_most_and_never_thanked() -> None:
    first, repeats = [], []
    for seed in range(40):
        heard = Heard(around(CALL_MEDIANS, seed), seed=seed)
        assert heard.said["ack"] == 0 and "end" not in heard.kinds, seed
        assert heard.silent_holds == 0, seed
        first.append(heard.said["first"])
        repeats.append(heard.said["repeat"])
    assert max(first) == 1
    assert statistics.mean(repeats) < 2


@pytest.mark.parametrize("score", THANKED + [0.30, 0.38, 0.44, 0.449])
def test_a_score_under_the_clear_limit_says_nothing_and_thanks_nobody(score: float) -> None:
    heard = Heard([0.7] * 4 + [0.2] * 4 + [score] * 60)
    assert heard.said["ack"] == 0
    assert heard.kinds == ["start"]
    settled = 8 * CHECK_S + 2 * CHECK_S  # the second check in a row that is no longer bad
    assert [line for at, line in heard.lines if at > settled] == []
    assert set(heard.words[9:]) == {"unknown"}


@pytest.mark.parametrize("score", THANKED + [0.38, 0.44])
def test_scores_in_between_never_open_an_episode(score: float) -> None:
    heard = Heard([0.7] * 4 + [score] * 60)
    assert heard.lines == [] and heard.kinds == []


@pytest.mark.parametrize("back", [0.451, 0.46, 0.60, 0.707])
@pytest.mark.parametrize("between", [0, 1, 6])
def test_a_real_return_ends_it_with_the_second_check(back: float, between: int) -> None:
    heard = Heard([0.7] * 4 + [0.2] * 5 + [0.35] * between + [back] * 4)
    at = 9 + between
    assert heard.flagged[at] and not heard.flagged[at + 1]
    assert heard.said["ack"] <= 1
    if between == 0:
        assert heard.said["ack"] == 1


def test_one_good_check_alone_is_no_return() -> None:
    heard = Heard([0.7] * 4 + [0.2] * 4 + [0.6, 0.2, 0.6, 0.35, 0.6, 0.2] * 5)
    assert heard.said["ack"] == 0 and heard.kinds == ["start"]


def test_the_swap_of_18_december_is_told_and_the_return_thanked() -> None:
    heard = Heard(SWAP)
    assert heard.said["first"] == 1 and heard.said["ack"] == 1
    assert heard.kinds == ["start", "end"]
    assert heard.words[4:11] == ["mismatch"] * 7
    # the third bad check, and her line one second later
    assert heard.lines[0] == (4 * CHECK_S + ip.FIRST_DELAY_S, "first")


def test_a_first_swap_is_found_with_the_same_check_as_before() -> None:
    for seed in range(200):
        rng = random.Random(seed)
        base, other = rng.uniform(0.45, 0.8), rng.uniform(0.10, 0.27)
        sims = around([base], seed, 0.05, rng.randint(3, 20)) + around([other], seed + 1, 0.04, 20)
        today = Today()
        before = [today.check(sim) for sim in sims]
        heard = Heard(sims)
        assert True in before
        assert heard.flagged.index(True) == before.index(True), (seed, sims)


def test_an_honest_candidate_with_dips_is_not_accused_for_longer() -> None:
    """Dips of a few checks that come straight back, and dips that come back by way of 0.30 to 0.45."""
    for seed in range(200):
        rng = random.Random(seed)
        sims: list[float] = []
        straight = seed % 2 == 0
        for _ in range(4):
            sims += [rng.uniform(0.50, 0.85) for _ in range(rng.randint(4, 12))]
            sims += [rng.uniform(0.10, 0.29) for _ in range(rng.randint(1, 5))]
            if not straight:
                sims += [rng.uniform(0.31, 0.44) for _ in range(rng.randint(1, 4))]
        sims += [0.7] * 4
        today = Today()
        before = [today.check(sim) for sim in sims]
        heard = Heard(sims, seed=seed)
        accused = [word == "mismatch" for word in heard.words]
        assert not any(now and not then for now, then in zip(accused, before)), (seed, sims)
        if straight:
            assert heard.flagged == before, (seed, sims)
        assert not heard.flagged[-1]


def test_a_swap_after_an_unclear_stretch_is_told_again() -> None:
    """The dim light opened the episode, the scores settled at 0.32, and then somebody else sits down."""
    for quiet in (4, 10, 40):
        heard = Heard([0.7] * 4 + [0.28] * 3 + [0.33] * quiet + [0.21] * 12)
        swap = (7 + quiet) * CHECK_S
        assert heard.words[7 + quiet + 2] == "mismatch", quiet
        told = [at - swap for at, _line in heard.lines if at >= swap]
        assert told and told[0] <= 2 * CHECK_S + ip.REPEAT_S + ip.REPEAT_JITTER_S + 1.0, (quiet, heard.lines)


def test_a_swap_after_an_unclear_stretch_is_told_as_soon_as_before_and_never_held_in_silence() -> None:
    """Before the change her line came 7 s after the swap (third bad check, one second).  A hold without
    a word is what the challenge (point 17) forbids after an unclear stretch."""
    heard = Heard([0.7] * 4 + [0.28] * 3 + [0.33] * 10 + [0.21] * 12)
    swap = 17 * CHECK_S
    told = [at - swap for at, _line in heard.lines if at >= swap]
    assert heard.silent_holds == 0
    assert told and told[0] <= 7.0 + CHECK_S, told


def test_the_check_after_the_call_is_as_it_was() -> None:
    """The plain hub (no live identity): one check at 0.30 still ends it."""
    hub = plain_hub()
    _words, events = face_series(hub, [0.7] + [0.2] * 6 + [0.31])
    assert [event.kind for event in events] == ["start", "end"]
