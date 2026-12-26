"""No pattern that reads a caller's turn may freeze the call.

The patterns run on the event loop. One repeated group whose alternatives
overlap doubles the work with every word, so each pattern is run on input made
from its own shape: every open repeat filled up, and an end that cannot match.
"""

from __future__ import annotations

import random
import re
import sys
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import phone  # noqa: E402

try:
    from re import _parser as _sre  # Python 3.11 and later
except ImportError:  # pragma: no cover
    import sre_parse as _sre  # type: ignore[no-redef]

_NAMES = re.compile(r"_(?:ASK|LATER|NOT_NOW|GATE|CALL|NO|QUOTED)_\w*RE|_WD_(?:STORY|OWN)\w*RE")
_LIMIT_MS = 50.0
#: Rising, so that a freeze shows at 24 words and never runs at 200.
_WORDS = (12, 16, 20, 24, 28, 32, 40, 200)
_WHOLE_TURN = 2000


def patterns() -> dict[str, re.Pattern[str]]:
    return {
        name: value for name, value in vars(phone).items()
        if isinstance(value, re.Pattern) and _NAMES.fullmatch(name)
    }


def _repeats(tree, found):
    for op, value in tree:
        name = str(op)
        if name in {"MAX_REPEAT", "MIN_REPEAT"}:
            if value[1] >= 3:
                found.append(id(value))
            _repeats(value[2], found)
        elif name == "SUBPATTERN":
            _repeats(value[3], found)
        elif name == "BRANCH":
            for branch in value[1]:
                _repeats(branch, found)
        elif name in {"ASSERT", "ASSERT_NOT"}:
            _repeats(value[1], found)
    return found


def _holds(tree, hot, known):
    if id(tree) not in known:
        known[id(tree)] = set(_repeats(tree, []))
    return hot in known[id(tree)]


def _write(tree, rng, hot, words, known):
    """One text of the pattern's own shape; the ``hot`` repeat gets ``words``."""
    out = []
    for op, value in tree:
        name = str(op)
        if name == "LITERAL":
            out.append(chr(value))
        elif name in {"MAX_REPEAT", "MIN_REPEAT"}:
            low, high, inner = value
            times = min(words, int(high)) if id(value) == hot else rng.randint(low, max(low, min(int(high), low + 1)))
            out.extend(_write(inner, rng, hot, words, known) for _ in range(times))
        elif name == "SUBPATTERN":
            out.append(_write(value[3], rng, hot, words, known))
        elif name == "BRANCH":
            branches = value[1]
            holding = [b for b in branches if _holds(b, hot, known)]
            out.append(_write(rng.choice(holding or branches), rng, hot, words, known))
        elif name == "ASSERT" and value[0] == 1:
            out.append(_write(value[1], rng, hot, words, known))
        elif name in {"IN", "ANY", "NOT_LITERAL"}:
            out.append(rng.choice(["a", " ", "1"]))
    return "".join(out)


def _millis(pattern, text):
    best = float("inf")
    for _ in range(3):  # the machine may be busy: the best of three counts
        start = time.perf_counter()
        for _match in pattern.finditer(text):
            pass
        best = min(best, (time.perf_counter() - start) * 1000)
        if best <= _LIMIT_MS:
            break
    return best


def slowest(pattern, seed=5, rounds=2):
    """(milliseconds, text) of the first input over the limit, else the worst."""
    rng = random.Random(seed)
    tree = _sre.parse(pattern.pattern, pattern.flags)
    worst = (0.0, "")
    known: dict[int, set[int]] = {}
    for hot in _repeats(tree, []) or [None]:
        for words in _WORDS:
            for _ in range(rounds):
                whole = _write(tree, rng, hot, words, known)[:_WHOLE_TURN].strip()
                # Without its last word the text cannot match, so every way to
                # read it is tried.
                for text in (whole + " xx", whole.rpartition(" ")[0] + " xx"):
                    worst = max(worst, (_millis(pattern, text), text))
                    if worst[0] > _LIMIT_MS:
                        return worst
    return worst


class TestNoPatternFreezesTheCall(unittest.TestCase):
    def test_the_check_finds_a_group_that_can_match_a_word_twice(self):
        bad = re.compile(r"\bnot now\b(?=.*\b(?:half|an?|few)(?: (?:an|a|half|few|(?:half|an?|few)))* minutes?\b)")
        self.assertGreater(slowest(bad)[0], _LIMIT_MS)

    def test_every_pattern_is_quick_on_its_own_words(self):
        found = patterns()
        self.assertGreater(len(found), 20)
        for name, pattern in found.items():
            with self.subTest(name):
                took, text = slowest(pattern)
                self.assertLessEqual(took, _LIMIT_MS, text[:160])

    def test_the_readers_are_quick_on_long_turns(self):
        counts = "half few an one a two few half one an two a ten some couple of"
        for words in ("not now " + counts, "call me at " + counts, "do not call me again and again please",
                      "customers say stop calling me", "mujhe call mat karo dobara", "remove my number from your list"):
            for length in (40, 200):
                text = " ".join((words.split() * length)[:length])
                for reader in (phone.gate_reply_is_a_stop, phone.classify_midcall_withdrawal,
                               phone.phone_preconsent_callback_requested):
                    with self.subTest(reader=reader.__name__, words=words, length=length):
                        took = float("inf")
                        for _ in range(3):
                            start = time.perf_counter()
                            reader(text)
                            took = min(took, (time.perf_counter() - start) * 1000)
                        self.assertLessEqual(took, 2 * _LIMIT_MS)


if __name__ == "__main__":
    unittest.main()
