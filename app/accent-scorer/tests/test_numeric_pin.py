"""Pins the numeric path of accent_scorer/scorer.py to the research core that produced the held-out result.

Each numeric function's source text (inspect.getsource, CRLF -> LF) is hashed and compared with the
sha256 recorded from the research core's scorer.py (the research pass 5 file that gave AUC 0.7416
on the 30 TA-rated clips). For the three places the service copy touched (_decode, _pooled_layer and
the speech / leak / cap block of score_candidate) the service-only lines listed below are taken out first
and the rest must still hash to the research value.

CHANGING ANY OF THESE FUNCTIONS INVALIDATES THE HELD-OUT RESULT: it needs a new model version (and a new
validation), not an edit of the pins below.
"""

from __future__ import annotations

import hashlib
import inspect
import re

from accent_scorer import scorer

# sha256 of the research core's text, by the same normalisation as below.
RESEARCH = {
    "_frames_rms": "9ed613e5d6b10562ddc60a75523822f2ee5452f2dffb4700ef51c70a95bd1bca",
    "_speech_segments": "3be658b55020a590e7280ee6d60b5cdd4520b0d0c3825e979da1b82ba567b3ca",
    "_f0_median": "7dddb41b96e70a3a26787edb8a0cfb78895eeea7ac50c7b6ce7ff3e66b9ea852",
    "_apply_model": "5c7be88beb04d613442e3d25cadbcc6c32c26c96dd71b6d56e2f5c7b4644c1dc",
    "_decode": "0dfd6bee0e6a72be1dd727904d5b28b0a2b8237e9270ced66869a4778d95690f",
    "_pooled_layer": "6b6218f9222ef3c807dd5c42147272417ce3cff213b2ad68985c5a3bce0e1523",
    "score_candidate:speech_block": "da9812d6ba2b70bd66ce7d013d7fd462af1d6aa1fcc623b1871d4fc5b6e68d47",
}

# The service-only lines (stripped text) taken out before hashing, and the service signatures put back.
SERVICE_LINES = {
    "_decode": [
        'limit = int(max_s * SR) if max_s else None', 'n = 0', 'n += chunks[-1].shape[1]',
        'if limit is not None and n > limit:', 'raise ScoreStop("too_long")',
        'if c.format.name not in ALLOWED_CONTAINERS:', 'raise ValueError("container format not allowed")',
    ],
    "_pooled_layer": ["_check_stop(should_stop)"],
    "score_candidate:speech_block": ["_check_stop(should_stop)"],
}
SERVICE_REPLACE = {
    "_decode": [("def _decode(path: str, max_s: float | None = None):", "def _decode(path: str):"),
                ('av.open(str(path), options={"protocol_whitelist": "file"})', "av.open(str(path))")],
    "_pooled_layer": [("def _pooled_layer(x, st, should_stop=None):", "def _pooled_layer(x, st):")],
    "score_candidate:speech_block": [("_pooled_layer(x, st, should_stop)", "_pooled_layer(x, st)")],
}
BLOCK_START = "left = np.concatenate(lefts); right = np.concatenate(rights)"
BLOCK_END = 'out["seconds_taken"]'


def normalise(text: str) -> str:
    return text.replace("\r\n", "\n")


def without_docstring(text: str) -> str:
    return re.sub(r'\n[ ]*"""[\s\S]*?"""\n', "\n", text, count=1)


def speech_block(module) -> str:
    lines = normalise(inspect.getsource(module.score_candidate)).split("\n")
    start = next(i for i, line in enumerate(lines) if BLOCK_START in line)
    end = next(i for i, line in enumerate(lines) if BLOCK_END in line)
    return "\n".join(lines[start:end + 1]) + "\n"


def research_view(module, name: str) -> str:
    """The text of `name` with the service-only lines taken out (a no-op on the research core)."""
    text = speech_block(module) if name == "score_candidate:speech_block" else normalise(inspect.getsource(getattr(module, name)))
    if name == "_decode":
        text = without_docstring(text)
    for old, new in SERVICE_REPLACE.get(name, []):
        text = text.replace(old, new)
    drop = SERVICE_LINES.get(name, [])
    kept = [line for line in text.split("\n") if not any(line.strip().startswith(d) for d in drop)]
    return "\n".join(kept)


def digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def test_every_numeric_function_matches_the_research_core():
    for name, want in RESEARCH.items():
        assert digest(research_view(scorer, name)) == want, (
            f"{name} differs from the research core: this invalidates the held-out result; "
            "ship it only as a new model version with a new validation")


def test_the_untouched_functions_are_hashed_raw():
    # No line is taken out of these: their full source must be the research text.
    for name in ("_frames_rms", "_speech_segments", "_f0_median", "_apply_model"):
        assert name not in SERVICE_LINES and name not in SERVICE_REPLACE
        assert digest(normalise(inspect.getsource(getattr(scorer, name)))) == RESEARCH[name]


def test_the_numeric_constants_are_the_research_ones():
    assert (scorer.SR, scorer.WINDOW_S, scorer.TAIL_MIN_S, scorer.SEG_MIN_S) == (16000, 10.0, 0.5, 0.3)
    assert (scorer.RMS_HOP, scorer.RMS_WIN, scorer.LEAK_BOT_ACTIVE_SHARE, scorer.LEAK_LEVEL_RATIO) == (160, 480, 0.8, 2.0)
