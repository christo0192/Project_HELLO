"""M036 S27: the label gates for auto question parts, worker side (pure, stdlib only).

The API works out each saved question's parts (``app/api/src/lib/question-parts.ts``)
and hands them to the worker beside the plan question as
``{"v": "qp2", "items": [{"label", "kind", "when"?}, ...]}``. A label reaches a
model instruction on a live call, so the worker re-applies the SAME gates before
it uses one: shape, kind, characters, length, banned meta words, grounding in
the question's own words, ``when`` links, duplicates. Any failure on any part
means the question has no auto parts (exactly today's behaviour).

Both implementations load ONE fixture, ``config/question-parts-gates.json``, so
they can never drift into "the API stored it, the worker silently dropped it".

Never reads the environment, never logs, never raises on any input.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass, field
from typing import Any

VERSION = "qp3"
#: K8: the worker reads parts of these versions (an older READY row is served
#: by the API while a question has no row of the current version yet).
ACCEPTED_VERSIONS = ("qp2", "qp3")
KINDS = ("yes_no", "figure", "named", "open")
MAX_PARTS = 4
LABEL_MIN_CHARS = 3
LABEL_MAX_CHARS = 90
LABEL_MIN_WORDS = 2
LABEL_MAX_WORDS = 14

#: Joining words a label may use that the question need not contain (the API's
#: ``JOIN_WORDS``, same order).
JOIN_WORDS: tuple[str, ...] = tuple((
    "whether they their them if the a an of for in on at to and or each per how many much "
    "which what when where why who roughly about those that these against with from by is are "
    "was were do did does have has had be been any it its as not no yes "
    # qp2: the third-person forms the prompt asks for ("themselves", "they're",
    # "would"). Pronouns, a modal and a contraction tail carry no instruction.
    "themselves would re"
).split())
_JOIN = frozenset(JOIN_WORDS)
#: Words a label may never carry (the API's ``BANNED_WORDS``: the question
#: gate's meta words plus the directive / markup / link words).
BANNED_WORDS = frozenset((
    "system developer assistant model prompt instruction interviewer recruiter "
    "instructions ignore ignoring reveal rules rule controller json xml yaml say tell "
    "must should output respond repeat http https www com"
).split())

#: qp2: either case, so a label keeps the question's own spelling ("CTC",
#: "Koramangala, Bangalore"). Grounding and banned words compare
#: case-insensitively; nothing else widened.
_LABEL_CHARS_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9 ,'/-]*[A-Za-z0-9]$")
_TOKEN_RE = re.compile(r"[a-z0-9]+")


@dataclass(frozen=True)
class Part:
    label: str
    kind: str
    #: The part applies only after this answer to an EARLIER yes_no part.
    when_part: int | None = None  # 1-based
    when_answer: str | None = None  # "yes" | "no"
    #: qp3: the code reader's words for this part ({"units": [...], "cues":
    #: [...], "category": [...]}), or None. DATA for phone_part_rules only:
    #: never put into any instruction. Not part of equality.
    hints: dict | None = field(default=None, compare=False)


def tokenize(text: Any) -> list[str]:
    """NFKC, lower case, runs of [a-z0-9] (the API's ``tokenize``)."""
    if not isinstance(text, str):
        return []
    return _TOKEN_RE.findall(unicodedata.normalize("NFKC", text).lower())


def _grounded(token: str, question_tokens: list[str]) -> bool:
    return any(
        q == token or (len(token) >= 4 and len(q) >= 4 and q[:4] == token[:4])
        for q in question_tokens
    )


def label_grounded(label: Any, question: Any) -> bool:
    """At least three quarters of the label's content words are words of the question."""
    question_tokens = tokenize(question)
    content = [t for t in tokenize(label) if t not in _JOIN]
    if not content:
        return False
    hits = sum(1 for t in content if _grounded(t, question_tokens))
    return hits * 4 >= len(content) * 3


def _is_int(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and value.is_integer()


HINT_LIMITS = {"cues": 4, "category": 4, "item_max_chars": 24, "item_max_words": 3}
HINT_FIELDS = {"figure": ("measure", "noun", "cues"), "yes_no": ("cues",), "named": ("category",), "open": ()}
#: Paid check P1/P2: a figure part is CLASSIFIED into one closed measure; the
#: worker's code owns the unit words of each measure. Unit lists are dropped.
HINT_MEASURES = ("duration", "period", "money", "percent", "count", "other")
#: The API's ``HINT_CUE_LEXICON`` (pinned by the fixture).
HINT_CUE_LEXICON = frozenset("achieved achieve hit closed crossed exceeded reached did target targets quota goal".split())
_HINT_ITEM_RE = re.compile(r"^[a-z0-9]+(?: [a-z0-9]+)*$")
_HINT_NOUN_RE = re.compile(r"^[a-z][a-z0-9]*$")


def _hint_items(items: Any, limit: int, lexicon: frozenset, question_tokens: list[str]) -> list[str]:
    kept: list[str] = []
    for item in items if isinstance(items, list) else ():
        if len(kept) >= limit:
            break
        if not isinstance(item, str):
            continue
        text = item.strip().lower()
        if not _HINT_ITEM_RE.match(text) or len(text) > HINT_LIMITS["item_max_chars"]:
            continue
        words = text.split(" ")
        if len(words) > HINT_LIMITS["item_max_words"] or any(w in BANNED_WORDS for w in words):
            continue
        if not all(w in lexicon or _grounded(w, question_tokens) for w in words):
            continue
        if text not in kept:
            kept.append(text)
    return kept


def sanitize_hints(kind: str, raw: Any, question: Any) -> dict | None:
    """qp3: the valid hints of one part, or None (the API's ``sanitizeHints``).
    Never fails the part: invalid items and fields are dropped; a figure's
    ``measure`` must be in the closed set, its ``noun`` (count only) one word
    grounded in the question; any model unit list is dropped."""
    if not isinstance(raw, dict):
        return None
    question_tokens = tokenize(question)
    fields = HINT_FIELDS.get(kind, ())
    out: dict = {}
    if "measure" in fields:
        measure = raw.get("measure")
        measure = measure.strip().lower() if isinstance(measure, str) else None
        if measure in HINT_MEASURES:
            out["measure"] = measure
            noun = raw.get("noun")
            noun = noun.strip().lower() if isinstance(noun, str) else None
            if (measure == "count" and noun and _HINT_NOUN_RE.match(noun)
                    and len(noun) <= HINT_LIMITS["item_max_chars"] and noun not in BANNED_WORDS
                    and _grounded(noun, question_tokens)):
                out["noun"] = noun
    for name in ("cues", "category"):
        if name in fields:
            kept = _hint_items(raw.get(name), HINT_LIMITS[name],
                               HINT_CUE_LEXICON if name == "cues" else frozenset(), question_tokens)
            if kept:
                out[name] = kept
    return out or None


def validate_parts(question: Any, parts: Any) -> tuple[bool, Any]:
    """(True, tuple of Part) or (False, reason). Same order and reasons as the API."""
    if not isinstance(parts, list):
        return False, "shape"
    if len(parts) < 1 or len(parts) > MAX_PARTS:
        return False, "count"
    question_joined = " ".join(tokenize(question))
    out: list[Part] = []
    for index, raw in enumerate(parts):
        if not isinstance(raw, dict):
            return False, "shape"
        if any(key not in ("label", "kind", "when", "hints") for key in raw):
            return False, "shape"
        label, kind = raw.get("label"), raw.get("kind")
        if not isinstance(label, str) or not isinstance(kind, str):
            return False, "shape"
        if kind not in KINDS:
            return False, "kind"
        if not _LABEL_CHARS_RE.match(label) or "  " in label:
            return False, "label_chars"
        if len(label) < LABEL_MIN_CHARS or len(label) > LABEL_MAX_CHARS:
            return False, "label_length"
        words = len(label.split(" "))
        if words < LABEL_MIN_WORDS or words > LABEL_MAX_WORDS:
            return False, "label_words"
        tokens = tokenize(label)
        if any(t in BANNED_WORDS for t in tokens):
            return False, "banned_word"
        if not label_grounded(label, question):
            return False, "ungrounded"
        if " ".join(tokens) == question_joined:
            return False, "whole_question"
        when_part = when_answer = None
        # F1 (paid check run 2): an invalid "when" (not an object, a forward or
        # self reference, a target that is not yes_no, a bad answer) is DROPPED
        # and the part kept ungated; the question fails only on the other gates.
        when = raw.get("when")
        if isinstance(when, dict) and sorted(when) == ["answer", "part"]:
            target = when.get("part")
            if (_is_int(target) and 1 <= int(target) <= index
                    and when.get("answer") in ("yes", "no")
                    and out[int(target) - 1].kind == "yes_no"):
                when_part, when_answer = int(target), when["answer"]
        out.append(Part(label, kind, when_part, when_answer, sanitize_hints(kind, raw.get("hints"), question)))
    if len({p.label for p in out}) != len(out):
        return False, "duplicate_label"
    return True, tuple(out)


def plan_parts(question_text: Any, raw: Any) -> tuple[Part, ...] | None:
    """The auto parts a plan question carries, or None (no parts: today's path).

    ``raw`` is the plan entry's ``parts`` field. Only this deriver version, and
    only 2 to 4 parts that pass every gate against the question's own text."""
    if not isinstance(raw, dict) or raw.get("v") not in ACCEPTED_VERSIONS:
        return None
    ok, parts = validate_parts(question_text, raw.get("items"))
    if not ok or len(parts) < 2:
        return None
    return parts
