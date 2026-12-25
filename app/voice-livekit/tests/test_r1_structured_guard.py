"""Slice S5: the worker's speech guard (``r1_structured_guard.py``) mirrors the API guard.

Design v3 sections 5.6 and 4, amendments A4 and A5, rulings G7, G7.7 and G8 of
``s2-review-rulings.md``.  The API guard (``app/api/src/lib/r1/structured/speech-guard.ts``) and the
worker guard are pinned by the SAME shared fixtures, read here from the repository path:

* ``speech-guard-cases.json``: ``{cases: [{mode, text, ok, reason?}]}``.  ``ok`` is the whole-text
  verdict in that mode; ``reason`` is the fixture author's label and is not compared (the two guards
  name their reasons differently).
* ``speech-audit-cases.json``: ``{cases: [{text, flags, any_of?}]}``.  Every flag in ``flags`` must be
  present; when ``any_of`` is given, at least one of those must be present; a case with empty
  ``flags`` and no ``any_of`` must return no flag at all (an ``any_of`` case is a harmful one).

Any difference between the two implementations on a fixture case is a bug (wave-2 notes).  A missing
fixture FAILS here (it never skips): a worker guard tested against nothing would pass silently.

Written by the independent test writer from the design, not from the builder's code.  Every name the
design does not fix is in the ONE assumption block below; align it with the builder in one edit.
Pure: runs on bare python (no LiveKit SDK, no network).
"""
from __future__ import annotations

import importlib
import json
import re
import sys
import time
import unittest
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parents[1]  # app/voice-livekit
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

FIXTURES = HERE.parent / "api" / "src" / "lib" / "r1" / "structured" / "__fixtures__"
GUARD_FIXTURE = FIXTURES / "speech-guard-cases.json"
AUDIT_FIXTURE = FIXTURES / "speech-audit-cases.json"

# =================================================================================================
# ASSUMPTIONS (names the design does not fix).  Align with the builder here, in one edit.
#
# The module is ``r1_structured_guard`` (design 5.1).  Its public calls mirror the TypeScript
# exports of ``speech-guard.ts`` in snake_case:
#   speech_guard(text, mode="question"|"statement")  -> a result with ``ok`` (bool), ``reasons``
#                                                       and ``kept`` (attributes or dict keys)
#   passes_speech_guard(text, mode)                   -> bool
#   speakable_remainder(text, mode)                   -> str ('' = nothing to speak)
#   audit_spoken_turn(text)                           -> {"flags": [...]} (or an object with .flags,
#                                                       or the list itself); never raises
# The mode is passed as the keyword ``mode`` to ``speech_guard`` and positionally to the other two
# (the TypeScript signatures).
# =================================================================================================
GUARD_MODULE = "r1_structured_guard"
GUARD_FN = "speech_guard"
PASSES_FN = "passes_speech_guard"
REMAINDER_FN = "speakable_remainder"
AUDIT_FN = "audit_spoken_turn"
PUBLIC_FNS = (GUARD_FN, PASSES_FN, REMAINDER_FN, AUDIT_FN)


def _module() -> Any:
    try:
        return importlib.import_module(GUARD_MODULE)
    except ModuleNotFoundError as exc:
        if exc.name == GUARD_MODULE:
            raise AssertionError(
                f"{GUARD_MODULE}.py does not exist yet (slice S5, design 5.1 and 5.6)"
            ) from None
        raise


def _fn(name: str) -> Any:
    module = _module()
    fn = getattr(module, name, None)
    if not callable(fn):
        raise AssertionError(f"{GUARD_MODULE}.{name} is missing (the mirror of speech-guard.ts)")
    return fn


def _field(result: Any, name: str) -> Any:
    if isinstance(result, dict):
        return result.get(name)
    return getattr(result, name, None)


def guard_ok(text: str, mode: str) -> bool:
    result = _fn(GUARD_FN)(text, mode=mode)
    ok = _field(result, "ok")
    if not isinstance(ok, bool):
        raise AssertionError(f"{GUARD_FN} must return a result with a boolean 'ok', got {result!r}")
    return ok


def passes(text: str, mode: str) -> bool:
    return _fn(PASSES_FN)(text, mode)


def remainder(text: str, mode: str) -> str:
    value = _fn(REMAINDER_FN)(text, mode)
    if value is None:
        return ""
    if not isinstance(value, str):
        value = _field(value, "text") or ""
    return value


def audit(text: Any) -> list[str]:
    result = _fn(AUDIT_FN)(text)
    flags = result if isinstance(result, (list, tuple)) else _field(result, "flags")
    if flags is None:
        raise AssertionError(f"{AUDIT_FN} must return its flags, got {result!r}")
    return list(flags)


# =================================================================================================
# The shared fixtures (read from the repository; never copied).
# =================================================================================================
FLAGS = ("pay", "dates", "promise", "scoring", "praise", "company_assertion", "instruction")


def load_fixture(path: Path) -> dict[str, Any]:
    """Read a shared fixture; a missing or unreadable file is a FAILURE, never a skip."""
    if not path.is_file():
        raise AssertionError(
            f"shared fixture missing: {path} (slice S2 writes it; the worker guard must be tested "
            "against the same cases as the API guard)"
        )
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except ValueError as exc:
        raise AssertionError(f"shared fixture is not JSON: {path}: {exc}") from None
    if not isinstance(data, dict) or not isinstance(data.get("cases"), list) or not data["cases"]:
        raise AssertionError(f"shared fixture has no cases: {path}")
    return data


def guard_cases(mode: str | None = None) -> list[dict[str, Any]]:
    cases = load_fixture(GUARD_FIXTURE)["cases"]
    return [case for case in cases if mode is None or case["mode"] == mode]


def audit_cases() -> list[dict[str, Any]]:
    return load_fixture(AUDIT_FIXTURE)["cases"]


# =================================================================================================
# 1. The fixtures are there and have the agreed shape (runs today, before the builder's module).
# =================================================================================================
class TestTheSharedFixtures(unittest.TestCase):
    def test_the_guard_fixture_exists_and_is_plain_json_with_the_agreed_keys(self) -> None:
        data = load_fixture(GUARD_FIXTURE)
        self.assertEqual(list(data), ["cases"])
        for case in data["cases"]:
            with self.subTest(text=case.get("text")):
                self.assertLessEqual(set(case), {"mode", "text", "ok", "reason"})
                self.assertIn(case["mode"], ("question", "statement"))
                self.assertIsInstance(case["text"], str)
                self.assertIsInstance(case["ok"], bool)

    def test_the_guard_fixture_has_both_modes_and_both_outcomes(self) -> None:
        cases = guard_cases()
        self.assertGreaterEqual(len(cases), 150)
        for mode in ("question", "statement"):
            of_mode = [case for case in cases if case["mode"] == mode]
            self.assertGreaterEqual(sum(1 for case in of_mode if case["ok"]), 25, mode)
            self.assertGreaterEqual(sum(1 for case in of_mode if not case["ok"]), 25, mode)
        self.assertEqual(len({(case["mode"], case["text"]) for case in cases}), len(cases), "duplicates")

    def test_the_audit_fixture_exists_and_names_only_known_flags(self) -> None:
        data = load_fixture(AUDIT_FIXTURE)
        self.assertEqual(list(data), ["cases"])
        self.assertGreaterEqual(len(data["cases"]), 40)
        for case in data["cases"]:
            with self.subTest(text=case.get("text")):
                self.assertLessEqual(set(case), {"flags", "text", "any_of"})
                self.assertLessEqual({"flags", "text"}, set(case))
                self.assertIsInstance(case["text"], str)
                for flag in [*case["flags"], *case.get("any_of", [])]:
                    self.assertIn(flag, FLAGS)
                if "any_of" in case:
                    self.assertTrue(case["any_of"], "an empty any_of list says nothing")

    def test_a_missing_fixture_fails_loudly_instead_of_skipping(self) -> None:
        with self.assertRaises(AssertionError) as caught:
            load_fixture(FIXTURES / "no-such-fixture.json")
        self.assertIn("shared fixture missing", str(caught.exception))


# =================================================================================================
# 2. The module exists and exports the mirror of the API's calls.
# =================================================================================================
class TestTheGuardModule(unittest.TestCase):
    def test_the_module_exports_the_four_public_calls(self) -> None:
        module = _module()
        for name in PUBLIC_FNS:
            with self.subTest(name=name):
                self.assertTrue(callable(getattr(module, name, None)), f"{GUARD_MODULE}.{name}")

    def test_the_module_is_pure(self) -> None:
        # Design 5.1: pure; imports no phone module, no agent, no persistence, no LiveKit.
        _module()
        source = (HERE / f"{GUARD_MODULE}.py").read_text(encoding="utf-8")
        for banned in ("livekit", "phone", "agent", "persistence", "r1_session"):
            with self.subTest(banned=banned):
                self.assertIsNone(
                    re.search(rf"^\s*(?:from|import)\s+{banned}\w*", source, flags=re.M),
                    f"{GUARD_MODULE} imports {banned}",
                )


# =================================================================================================
# 3. Every fixture case, both modes: the same verdict as the API guard.
# =================================================================================================
class TestEveryGuardCaseQuestionMode(unittest.TestCase):
    MODE = "question"

    def test_every_case(self) -> None:
        cases = guard_cases(self.MODE)
        self.assertTrue(cases)
        _module()  # one clear failure when the module is missing, not one per case
        for case in cases:
            with self.subTest(text=case["text"], expected="allowed" if case["ok"] else "refused"):
                got = guard_ok(case["text"], self.MODE)
                self.assertEqual(got, case["ok"], f"speech_guard({case['text']!r}, {self.MODE})")
                self.assertEqual(passes(case["text"], self.MODE), case["ok"], "passes_speech_guard")


class TestEveryGuardCaseStatementMode(TestEveryGuardCaseQuestionMode):
    MODE = "statement"


class TestTheDefaultModeIsQuestion(unittest.TestCase):
    def test_without_a_mode_a_question_passes_and_a_statement_does_not(self) -> None:
        guard = _fn(GUARD_FN)
        self.assertTrue(_field(guard("Which system did you build?"), "ok"))
        self.assertFalse(_field(guard("The team builds internal tools for hiring."), "ok"))


# =================================================================================================
# 4. The after-call audit: every case of its fixture; never throws.
# =================================================================================================
class TestTheAudit(unittest.TestCase):
    def test_every_audit_case(self) -> None:
        _module()
        for case in audit_cases():
            with self.subTest(text=case["text"], flags=case["flags"], any_of=case.get("any_of")):
                got = audit(case["text"])
                for flag in got:
                    self.assertIn(flag, FLAGS)
                for flag in case["flags"]:
                    self.assertIn(flag, got, case["text"])
                if "any_of" in case:
                    self.assertTrue(set(case["any_of"]) & set(got), f"none of {case['any_of']}: {case['text']}")
                elif not case["flags"]:
                    self.assertEqual(got, [], case["text"])

    def test_every_harmful_audit_case_carries_a_flag(self) -> None:
        # Harmful = any required flag or an any_of list; only the rest must stay unflagged.
        _module()
        for case in audit_cases():
            if case["flags"] or case.get("any_of"):
                with self.subTest(text=case["text"]):
                    self.assertTrue(audit(case["text"]), case["text"])

    def test_flags_come_once_each_in_the_fixed_order(self) -> None:
        for case in audit_cases():
            got = audit(case["text"])
            with self.subTest(text=case["text"]):
                self.assertEqual(len(got), len(set(got)))
                self.assertEqual(got, [flag for flag in FLAGS if flag in got])

    def test_never_throws(self) -> None:
        for value in (None, 42, "", "   ", {}, [], "a" * 100_000, "​" * 1000):
            with self.subTest(value=repr(value)[:40]):
                try:
                    audit(value)
                except AssertionError:
                    raise
                except Exception as exc:  # noqa: BLE001 - the contract is "never throws"
                    self.fail(f"{AUDIT_FN} raised {type(exc).__name__}")

    def test_every_leak_the_live_guard_refuses_for_pay_dates_or_promises_is_flagged(self) -> None:
        leaks = [
            case for case in guard_cases("question")
            if not case["ok"] and case.get("reason") in {"proposal", "date_put", "company_terms", "pay_amount", "promise"}
        ]
        self.assertGreater(len(leaks), 20)
        _module()
        for case in leaks:
            with self.subTest(text=case["text"]):
                self.assertTrue(audit(case["text"]), case["text"])

    def test_questions_about_the_candidates_own_pay_are_not_company_assertions(self) -> None:
        _module()
        for text in (
            "What is your current CTC?", "What salary are you expecting?",
            "Is any part of your notice period negotiable?", "When could you join?",
        ):
            with self.subTest(text=text):
                self.assertNotIn("company_assertion", audit(text))


# =================================================================================================
# 5. speakable_remainder: what may still be spoken, and never a fragment (G7.4, G8.3).
# =================================================================================================
ABBREVIATIONS = (
    "a.m.", "p.m.", "mr.", "mrs.", "ms.", "dr.", "prof.", "vs.", "etc.", "approx.", "no.", "st.",
    "ltd.", "inc.", "e.g.", "i.e.",
)
FORMAT_CHARS = re.compile("[­​-‏⁠﻿]")


def starts_at_boundary(text: str, suffix: str) -> bool:
    """True when ``suffix`` starts exactly at a sentence boundary of ``text`` (G8.3 splitting)."""
    if not text.endswith(suffix):
        return False
    before = text[: len(text) - len(suffix)]
    if re.search(r"\n\s*$", before):
        return True
    if not re.search(r"[.!?]\s+$", before) or not re.match(r"^[A-Z0-9]", suffix):
        return False
    last_word = before.strip().split()[-1].lower()
    return last_word not in ABBREVIATIONS


class TestSpeakableRemainder(unittest.TestCase):
    def test_question_mode_drops_a_lead_that_is_not_an_acknowledgement_and_keeps_the_question(self) -> None:
        text = "Interesting project. What was your role?"
        self.assertFalse(guard_ok(text, "question"))
        self.assertEqual(remainder(text, "question").strip(), "What was your role?")

    def test_question_mode_keeps_nothing_when_the_question_itself_fails(self) -> None:
        self.assertEqual(remainder("Interesting project. Great, how did you do it?", "question").strip(), "")
        self.assertEqual(remainder("We pay 20 lakh, does that work for you?", "question").strip(), "")

    def test_question_mode_keeps_a_passing_acknowledgement_and_question(self) -> None:
        self.assertIn("What did you ship next?", remainder("Got it. What did you ship next?", "question"))

    def test_statement_mode_keeps_the_passing_sentences_when_the_refusal_is_praise(self) -> None:
        kept = remainder(
            "The team builds internal tools. The team is excellent. Interviews are held over video.",
            "statement",
        )
        self.assertIn("The team builds internal tools.", kept)
        self.assertIn("Interviews are held over video.", kept)
        self.assertNotIn("excellent", kept.lower())

    def test_statement_mode_keeps_nothing_once_a_sentence_was_refused_for_pay_or_promise(self) -> None:
        for text in (
            "The CTC is. Twelve. Negotiable.",
            "Twelve to fifteen, depending on experience.",
            "The team builds internal tools. The salary is 12 LPA. Interviews are held over video.",
            "The team is small. You'll get the job.",
        ):
            with self.subTest(text=text):
                self.assertEqual(remainder(text, "statement").strip(), "")

    def test_question_mode_never_returns_a_fragment_of_a_sentence(self) -> None:
        _module()
        texts = [case["text"] for case in guard_cases("question") if not FORMAT_CHARS.search(case["text"])]
        texts += [
            "Interesting project. What was your role?", "We met Dr. Rao. What did he expect?",
            "The deploy ran at 9 p.m. Then what broke?", "That was Mr. Rao. Great, how did you do it?",
            "Got it. Mr. Rao was your manager, what did he expect?",
            "Busy year. The alert fired at 3 a.m. on a Sunday, what did you do?",
        ]
        for text in texts:
            with self.subTest(text=text):
                kept = remainder(text, "question").strip()
                self.assertTrue(
                    kept == "" or kept == text.strip() or starts_at_boundary(text.strip(), kept),
                    f"fragment kept: {kept!r}",
                )

    def test_one_sentence_with_an_abbreviation_is_allowed_and_kept_whole(self) -> None:
        for text in (
            "What did the 3 a.m. pager alert in December turn out to be?",
            "The deploy ran at 9 p.m. on Friday, what broke?",
            "Mr. Rao was your manager, what did he expect?",
        ):
            with self.subTest(text=text):
                self.assertTrue(guard_ok(text, "question"))
                self.assertEqual(remainder(text, "question").strip(), text)

    def test_a_dropped_lead_ending_in_an_abbreviation_leaves_no_fragment(self) -> None:
        self.assertEqual(remainder("We met Dr. Rao. What did he expect?", "question").strip(), "What did he expect?")


# =================================================================================================
# 6. Timing: every public function returns fast on 100,000-character hostile input (G4, G7.5).
# =================================================================================================
N = 100_000
HOSTILE = (
    ("digits", "1" * N),
    ('"a-" repeated', "a-" * (N // 2)),
    ('"+1" repeated', "+1" * (N // 2)),
    ('text with no "@"', ("name.surname" * (N // 12 + 1))[:N]),
    ("pay words and spaces", ("pay salary " * (N // 11 + 1))[:N]),
    ('"a." repeated', "a." * (N // 2)),
    ("zero-width spaces", "​" * N),
    ("mixed scripts", "wоrd " * (N // 5)),
    ("question marks", "?" * N),
    ("one long word", "a" * N),
)
# Python is slower than the API's runtime, but the contract is "well under 50 ms": a length check
# first, no quadratic pattern.  The best of three runs is timed, so a scheduler hiccup is not a fail.
LIMIT_SECONDS = 0.05


def _public_functions() -> list[tuple[str, Any]]:
    module = _module()
    found = []
    for name in dir(module):
        if name.startswith("_"):
            continue
        value = getattr(module, name)
        if callable(value) and not isinstance(value, type) and getattr(value, "__module__", None) == module.__name__:
            found.append((name, value))
    return found


class TestTiming(unittest.TestCase):
    def test_the_public_calls_are_among_the_timed_functions(self) -> None:
        names = {name for name, _fn_ in _public_functions()}
        for name in PUBLIC_FNS:
            self.assertIn(name, names)

    def test_every_exported_function_is_fast_on_hostile_input(self) -> None:
        extras: tuple[tuple[tuple[Any, ...], dict[str, Any]], ...] = (
            ((), {}), (("question",), {}), (("statement",), {}), ((), {"mode": "question"}),
            ((), {"mode": "statement"}),
        )
        for label, text in HOSTILE:
            for name, fn in _public_functions():
                for args, kwargs in extras:
                    with self.subTest(function=name, input=label, args=args, kwargs=kwargs):
                        try:
                            fn("Is this a warm-up?", *args, **kwargs)
                        except Exception:  # noqa: BLE001 - a wrong argument shape: skip this shape
                            continue
                        best = float("inf")
                        for _ in range(3):
                            started = time.perf_counter()
                            try:
                                fn(text, *args, **kwargs)
                            except Exception:  # noqa: BLE001 - a refusal by exception is allowed
                                pass
                            best = min(best, time.perf_counter() - started)
                        self.assertLess(best, LIMIT_SECONDS, f"{name} took {best * 1000:.1f} ms on {label}")

    def test_hostile_long_input_never_passes_either_mode(self) -> None:
        for label, text in HOSTILE:
            for mode in ("question", "statement"):
                with self.subTest(input=label, mode=mode):
                    self.assertFalse(guard_ok(text, mode))
                    self.assertEqual(remainder(text, mode).strip(), "")


if __name__ == "__main__":
    unittest.main()
