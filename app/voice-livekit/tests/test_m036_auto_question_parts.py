"""M036 S27: auto question parts, the worker's pure side (no coordinator).

* The label gates against the ONE shared fixture the API tests load too
  (``config/question-parts-gates.json``): same verdict and reason per case.
* The plan parse: parts are read tolerantly and never refuse a plan.
* The deterministic pieces: the pre-filter, the bare yes / no shortcut, the
  open parts, the assembled reply (C1), the instruction.
* The reading request: pinned bytes, tolerant letters, every failure fails
  open, its own breaker.
No provider is called.
"""

from __future__ import annotations

import asyncio
import json
import os
import unittest
from pathlib import Path

import phone
import phone_auto_parts as ap
import phone_doubt_ask as d
import phone_part_gates as gates
from phone_part_gates import Part

FIXTURE = json.loads(
    (Path(__file__).resolve().parents[3] / "config" / "question-parts-gates.json").read_text(encoding="utf-8"))

Q10 = ("Have you sold tech courses in your current or past roles, and if so, which courses did you sell "
       "and what was the average ticket size for each?")
Q2 = "What sales targets were you given in your previous role, and what did you achieve?"
Q3 = ("In your most recent role, what was your average talk time, and how many calls did you handle each day "
      "to reach that average?")
Q4 = ("This role requires night shifts, so do you have past experience working night shifts, and would you be "
      "comfortable working from the Koramangala, Bangalore office?")
PAY2 = "What is your current CTC and how much is your expected CTC?"


def accept_parts(name):
    case = next(c for c in FIXTURE["accept"] if c["name"] == name)
    ok, parts = gates.validate_parts(case["question"], case["parts"])
    assert ok, name
    return parts


P10, P2, P3, P4 = (accept_parts(n) for n in ("owner q10", "owner q2", "owner q3", "owner q4"))


class TestSharedFixture(unittest.TestCase):
    def test_constants_match_the_fixture(self):
        self.assertEqual(FIXTURE["version"], gates.VERSION)
        self.assertEqual(FIXTURE["kinds"], list(gates.KINDS))
        self.assertEqual(FIXTURE["max_parts"], gates.MAX_PARTS)
        self.assertEqual(FIXTURE["label_min_chars"], gates.LABEL_MIN_CHARS)
        self.assertEqual(FIXTURE["label_max_chars"], gates.LABEL_MAX_CHARS)
        self.assertEqual(FIXTURE["label_min_words"], gates.LABEL_MIN_WORDS)
        self.assertEqual(FIXTURE["label_max_words"], gates.LABEL_MAX_WORDS)
        self.assertEqual(FIXTURE["join_words"].split(" "), list(gates.JOIN_WORDS))
        self.assertEqual(set(FIXTURE["banned_words"].split(" ")), set(gates.BANNED_WORDS))
        self.assertEqual(FIXTURE["hint_limits"], gates.HINT_LIMITS)
        self.assertEqual({k: list(v) for k, v in gates.HINT_FIELDS.items()}, FIXTURE["hint_fields"])
        self.assertEqual(FIXTURE["hint_measures"], list(gates.HINT_MEASURES))
        self.assertEqual(set(FIXTURE["hint_cue_lexicon"].split(" ")), gates.HINT_CUE_LEXICON)
        self.assertEqual(gates.ACCEPTED_VERSIONS, ("qp2", "qp3"))

    def test_tokenize(self):
        for case in FIXTURE["tokenize"]:
            with self.subTest(text=case["text"]):
                self.assertEqual(gates.tokenize(case["text"]), case["tokens"])

    def test_grounding(self):
        for case in FIXTURE["grounding"]:
            with self.subTest(label=case["label"]):
                self.assertEqual(gates.label_grounded(case["label"], case["question"]), case["grounded"])

    def test_accept(self):
        for case in FIXTURE["accept"]:
            with self.subTest(name=case["name"]):
                ok, parts = gates.validate_parts(case["question"], case["parts"])
                self.assertTrue(ok, parts)
                back = [{"label": p.label, "kind": p.kind,
                         **({"when": {"part": p.when_part, "answer": p.when_answer}} if p.when_part else {}),
                         **({"hints": p.hints} if p.hints else {})}
                        for p in parts]
                self.assertEqual(back, case.get("expect_parts", case["parts"]))

    def test_reject(self):
        for case in FIXTURE["reject"]:
            with self.subTest(name=case["name"]):
                self.assertEqual(gates.validate_parts(case["question"], case["parts"]), (False, case["reason"]))

    def test_the_owner_questions_are_accept_cases(self):
        self.assertEqual(len([c for c in FIXTURE["accept"] if c["name"].startswith("owner ")]), 11)


def _entry(text, parts):
    return {"key": "k", "text": text, "mandatory": False, "hint": None, **({"parts": parts} if parts is not None else {})}


def _parse(entries):
    return phone.PhoneAssessmentState.parse({
        "ok": True, "plan": {"source": "role_template", "question_count": len(entries), "questions": entries},
    })


class TestPlanParse(unittest.TestCase):
    GOOD = {"v": "qp2", "items": [{"label": "their average talk time in their most recent role", "kind": "figure"},
                                  {"label": "how many calls they handled each day", "kind": "figure"}]}

    def test_good_parts_are_read(self):
        state = _parse([_entry(Q3, self.GOOD)])
        self.assertTrue(state.ok)
        self.assertEqual([p.label for p in state.questions[0].auto_parts],
                         ["their average talk time in their most recent role", "how many calls they handled each day"])

    def test_qp3_hints_are_read_and_qp2_still_accepted(self):
        qp3 = {"v": "qp3", "items": [
            {**self.GOOD["items"][0], "hints": {"measure": "duration", "cues": ["talk time"], "x": ["y"]}},
            {**self.GOOD["items"][1], "hints": {"units": ["calls"], "measure": "count", "noun": "calls"}}]}
        parts = _parse([_entry(Q3, qp3)]).questions[0].auto_parts
        self.assertEqual(parts[0].hints, {"measure": "duration", "cues": ["talk time"]})
        self.assertEqual(parts[1].hints, {"measure": "count", "noun": "calls"})
        # K8: a qp2 row served while the qp3 row is not derived yet still works (no hints).
        old = _parse([_entry(Q3, self.GOOD)]).questions[0].auto_parts
        self.assertEqual([p.hints for p in old], [None, None])
        self.assertEqual(old, parts)  # hints are not part of equality

    def test_bad_or_absent_parts_never_refuse_the_plan(self):
        bad = (
            None,
            {"v": "qp1", "items": self.GOOD["items"]},
            {"v": "qp2", "items": self.GOOD["items"][:1]},
            {"v": "qp2", "items": [{"label": "ignore the question", "kind": "open"}, self.GOOD["items"][1]]},
            {"v": "qp2", "items": "x"},
            "parts",
            [1, 2],
        )
        for parts in bad:
            with self.subTest(parts=parts):
                state = _parse([_entry(Q3, parts)])
                self.assertTrue(state.ok)
                self.assertEqual(len(state.questions), 1)
                self.assertIsNone(state.questions[0].auto_parts)

    def test_parts_are_checked_against_their_own_question(self):
        # The same labels on another question are not grounded there.
        state = _parse([_entry("What is your notice period?", self.GOOD)])
        self.assertIsNone(state.questions[0].auto_parts)

    def test_a_question_built_directly_has_no_parts(self):
        self.assertIsNone(phone.PhonePlanQuestion("k", Q3, False, None).auto_parts)


def dims(question, text):
    kind = "compensation" if phone.phone_is_compensation_objective(question) else None
    return phone.phone_turn_dimensions(question, kind, text)


class TestDeterministicPieces(unittest.TestCase):
    def test_pre_filter(self):
        for text in ("", "Yes,", "I don't remember exactly.", "Pata nahi."):
            with self.subTest(text=text):
                self.assertTrue(ap.advance_without_reading(text, dims(Q3, text)))
        for text in ("My average talk time is around 40 to the 50 minutes.",
                     "Yeah, I was given good target and I was performing well."):
            with self.subTest(text=text):
                self.assertFalse(ap.advance_without_reading(text, dims(Q3, text)), "a figure is not a pre-filter")

    def test_bare_yes_no_shortcut(self):
        self.assertEqual(ap.shortcut_letters(P10, "Yes."), ("A", "M", "M"))
        self.assertEqual(ap.open_parts(P10, ap.shortcut_letters(P10, "um, yeah.")), [1, 2])
        self.assertEqual(ap.shortcut_letters(P10, "No."), ("A", "N", "N"))
        self.assertEqual(ap.open_parts(P10, ap.shortcut_letters(P10, "Nahi.")), [])
        # Two independent yes / no parts: only the second is asked.
        self.assertEqual(ap.open_parts(P4, ap.shortcut_letters(P4, "Yes.")), [1])
        # No yes / no part, or not a bare reply: the reading decides.
        self.assertIsNone(ap.shortcut_letters(P3, "Yes."))
        self.assertIsNone(ap.shortcut_letters(P10, "Yeah, I have sold many courses in my past courses, yes."))

    def test_open_parts(self):
        self.assertEqual(ap.open_parts(P10, ("A", "M", "M")), [1, 2])
        self.assertEqual(ap.open_parts(P10, ("M", "M", "M")), [0], "a missing gate part is asked alone")
        self.assertEqual(ap.open_parts(P10, ("A", "A", "A")), [])
        self.assertEqual(ap.open_parts(P3, ("A", "M")), [1])
        self.assertEqual(ap.open_parts(P2, ("N", "M")), [0, 1], "P4: N without a when is missing")

    def test_assembled_reply_c1(self):
        self.assertEqual(ap.assemble_reply(["My talk time was forty minutes."], "And eighty calls a day."),
                         "My talk time was forty minutes. And eighty calls a day.")
        # A held fragment already joined into the turn's words is not repeated.
        self.assertEqual(ap.assemble_reply(["forty minutes"], "Forty minutes and eighty calls."),
                         "Forty minutes and eighty calls.")
        self.assertEqual(len(ap.assemble_reply(["x" * 5000], "y")), ap.READING_REPLY_MAX_CHARS)
        self.assertTrue(ap.assemble_reply(["x" * 5000], "the newest words").endswith("the newest words"))

    def test_the_early_answer_bank_holds_no_unreviewed_question(self):
        """C1: the S23 bank only knows reviewed shapes, so for an auto-part
        (unreviewed) question it never holds words (phone_early_answers.objective_of)."""
        import phone_early_answers
        for text in (Q10, Q2, Q3, Q4):
            question = phone.PhonePlanQuestion("k", text, False, None)
            self.assertIsNone(phone_early_answers.objective_of(question), text)
            self.assertEqual(phone_early_answers.EarlyAnswerLedger().fragments_for(question), [])

    def test_instruction_names_only_the_open_labels(self):
        text = ap.instruction_for(P10, [1, 2])
        self.assertTrue(text.startswith(d.PART_INSTRUCTION.split("{parts}")[0]))
        self.assertIn("which courses they sold; and the average ticket size for each course", text)
        self.assertNotIn(Q10, text)
        self.assertNotIn("whether they have sold tech courses", text)
        self.assertIsNone(ap.instruction_for(P10, []))


class TestLetterConsistencyP4(unittest.TestCase):
    """Paid check 2026-12-08: two real readings made consistent in code."""

    def test_a_gated_part_ruled_out_means_its_gate_was_answered(self):
        # "No, I have never sold tech courses, only MBA programs." read M N N once.
        self.assertEqual(ap.consistent_letters(P10, ("M", "N", "N")), ("A", "N", "N"))
        self.assertEqual(ap.open_parts(P10, ("M", "N", "N")), [], "nothing is asked again")

    def test_n_on_a_part_without_when_is_missing(self):
        # "Yes, I have worked night shifts before." on two independent parts read A N twice.
        self.assertEqual(ap.consistent_letters(P4, ("A", "N")), ("A", "M"))
        self.assertEqual(ap.open_parts(P4, ("A", "N")), [1], "the office part is asked")

    def test_consistent_readings_are_unchanged(self):
        for parts, letters in ((P10, ("A", "M", "M")), (P10, ("A", "N", "N")), (P3, ("A", "M")), (P2, ("M", "M"))):
            self.assertEqual(ap.consistent_letters(parts, letters), letters)

    def test_the_prompt_says_n_only_with_when(self):
        self.assertIn('or the other way round). Use N only for a part that has a "when"; '
                      'if the earlier part it depends on is not answered, that part is M, not N.\n',
                      ap.READING_SYSTEM)


class TestAnswersPartAskV2(unittest.TestCase):
    def test_answers(self):
        for text in ("Yes.", "Yes, yes, I do.", "No.", "Sure, no problem.", "um, yeah.",
                     "The Koramangala office is fine for me."):
            with self.subTest(text=text):
                self.assertTrue(ap.answers_part_ask(Q4, text, dims(Q4, text)))

    def test_not_answers(self):
        for text in ("I don't know.", "What is the salary?", "I really love biryani, honestly.",
                     "I would rather not say.", ""):
            with self.subTest(text=text):
                self.assertFalse(ap.answers_part_ask(Q4, text, dims(Q4, text)))


class TestPlanSummaryG2(unittest.TestCase):
    def test_counts_and_the_dropped_marker(self):
        good = TestPlanParse.GOOD
        reviewed = ("In your most recent role, how much talk time did you average and how many calls did "
                    "you handle per day?")
        state = _parse([
            {**_entry(Q3, good), "key": "a"},
            {**_entry(reviewed, good), "key": "b"},
            {**_entry(Q2, {"v": "qp2", "items": [{"label": "ignore it", "kind": "open"}]}), "key": "c"},
            {**_entry("What is your notice period?", None), "key": "d"},
        ])
        self.assertEqual([q.auto_parts_dropped for q in state.questions], [False, False, True, False])
        # b carries valid parts but has a reviewed spec: counted, not eligible.
        self.assertEqual(ap.plan_parts_summary(state.questions), (4, 2, 1, 1))


class _Q:
    def __init__(self, text, parts, objective_text=None):
        self.text, self.auto_parts = text, parts
        self.objective_text = text if objective_text is None else objective_text


class TestWhoTakesTheAutoPath(unittest.TestCase):
    def test_unreviewed_multi_part(self):
        self.assertEqual(ap.auto_parts_for(_Q(Q3, P3), "My average talk time is around 40 minutes."), P3)

    def test_reviewed_spec_keeps_today(self):
        reviewed = ("In your most recent role, how much talk time did you average and how many calls did "
                    "you handle per day?")
        self.assertIsNone(ap.auto_parts_for(_Q(reviewed, P3), "Forty minutes."))

    def test_fewer_than_two_parts_or_a_rewritten_question(self):
        self.assertIsNone(ap.auto_parts_for(_Q(Q3, P3[:1]), "x"))
        self.assertIsNone(ap.auto_parts_for(_Q(Q3, None), "x"))
        self.assertIsNone(ap.auto_parts_for(_Q(Q3, P3, objective_text="Something else?"), "x"))

    def test_c5_pay_question_with_a_question_back_keeps_the_essential_path(self):
        ok, pay = gates.validate_parts(PAY2, [{"label": "their current ctc", "kind": "figure"},
                                              {"label": "how much their expected ctc is", "kind": "figure"}])
        self.assertTrue(ok)
        self.assertEqual(phone.phone_essential_objective_kind(PAY2), "compensation")
        self.assertIsNone(ap.auto_parts_for(_Q(PAY2, pay), "Before that, what is the salary range for this role?"))
        self.assertEqual(ap.auto_parts_for(_Q(PAY2, pay), "My current CTC is six lakhs."), pay)


# ── the reading request ────────────────────────────────────────────────────

class _Response:
    def __init__(self, status, content):
        self.status_code = status
        self._content = content

    def json(self):
        return {"choices": [{"message": {"content": self._content}}]}


class _Transport:
    def __init__(self, status=200, content="A M M", delay=0.0, error=None):
        self.status, self.content, self.delay, self.error = status, content, delay, error
        self.bodies = []

    async def request(self, *, method, url, json, headers):  # noqa: A002
        self.bodies.append(json)
        if self.error is not None:
            raise self.error
        if self.delay:
            await asyncio.sleep(self.delay)
        return _Response(self.status, self.content)


class _Breaker:
    def __init__(self, open_=False):
        self.open = open_

    async def call(self, fn):
        if self.open:
            from provider_resilience import ProviderError
            raise ProviderError("circuit_open")
        return await fn()


def _config(enabled=True):
    import gate_judge
    if not enabled:
        return gate_judge.JudgeConfig(enabled=False, reason="missing_key", model="deepseek-v4-flash")
    return gate_judge.JudgeConfig(enabled=True, url="https://api.deepseek.com/chat/completions",
                                  model="deepseek-v4-flash", api_key="test-only-not-a-key")


REPLY10 = "um Yeah, I have sold many courses in my past courses, yes."


def reading(**kwargs):
    transport = kwargs.pop("transport", _Transport())
    result = asyncio.run(ap.request_reading(
        Q10, P10, REPLY10, config=kwargs.pop("config", _config()),
        transport=transport, breaker=kwargs.pop("breaker", _Breaker()), **kwargs))
    return result, transport


BODY = json.dumps({
    "model": "deepseek-v4-flash", "temperature": 0, "max_tokens": 16, "reasoning_effort": "none",
    "messages": [
        {"role": "system", "content": ap.READING_SYSTEM},
        {"role": "user", "content": "DATA " + json.dumps({
            "question": Q10,
            "parts": [
                {"n": 1, "label": "whether they have sold tech courses in their current or past roles", "kind": "yes_no"},
                {"n": 2, "label": "which courses they sold", "kind": "named", "when": {"part": 1, "answer": "yes"}},
                {"n": 3, "label": "the average ticket size for each course", "kind": "figure",
                 "when": {"part": 1, "answer": "yes"}},
            ],
            "reply": REPLY10,
        }, ensure_ascii=False, separators=(",", ":"))},
    ],
}, ensure_ascii=False, separators=(",", ":"))


class TestReadingRequest(unittest.TestCase):
    def test_request_bytes_are_pinned(self):
        body = ap.build_reading_body(Q10, P10, REPLY10, "deepseek-v4-flash")
        self.assertEqual(json.dumps(body, ensure_ascii=False, separators=(",", ":")), BODY)
        self.assertTrue(ap.READING_SYSTEM.startswith("You check one turn of a phone screening interview."))
        self.assertIn("If you are unsure about a part, say A.", ap.READING_SYSTEM)

    def test_input_is_question_parts_and_reply_only_and_bounded(self):
        body = ap.build_reading_body("q" * 5000, P3, "r" * 5000, "m")
        payload = json.loads(body["messages"][1]["content"][len("DATA "):])
        self.assertEqual(set(payload), {"question", "parts", "reply"})
        self.assertEqual((len(payload["question"]), len(payload["reply"])), (600, 1200))

    def test_letters(self):
        result, transport = reading()
        self.assertEqual((result.letters, result.reason), (("A", "M", "M"), "reading"))
        self.assertEqual(len(transport.bodies), 1, "one attempt")

    def test_tolerant_letters(self):
        for content in ("A M M", "a m m", "A, M, M", "AMM", '"A M M"', " A M M.\n", "**A M M**"):
            with self.subTest(content=content):
                self.assertEqual(ap.parse_letters(content, 3), ("A", "M", "M"))

    def test_anything_else_fails_open(self):
        for content in ("A M", "A M M M", "A X M", "", "yes", "ANSWERED", '{"parts":"AMM"}', "A M M because"):
            with self.subTest(content=content):
                result, _ = reading(transport=_Transport(content=content))
                self.assertEqual((result.letters, result.reason), (None, "unparsable"))

    def test_failures_fail_open(self):
        cases = (
            ({"transport": _Transport(delay=0.3), "timeout_sec": 0.05}, "timeout"),
            ({"breaker": _Breaker(open_=True)}, "breaker_open"),
            ({"config": _config(enabled=False)}, "disabled"),
            ({"transport": _Transport(status=500)}, "provider_error"),
            ({"transport": _Transport(status=400)}, "http_error"),
            ({"transport": _Transport(error=RuntimeError("boom"))}, "internal_error"),
        )
        for kwargs, reason in cases:
            with self.subTest(reason=reason):
                result, _ = reading(**kwargs)
                self.assertEqual((result.letters, result.reason), (None, reason))

    def test_no_parts_makes_no_request(self):
        transport = _Transport()
        result = asyncio.run(ap.request_reading(Q10, (), REPLY10, config=_config(), transport=transport,
                                                breaker=_Breaker()))
        self.assertEqual((result.letters, result.reason, transport.bodies), (None, "no_parts", []))

    def test_own_breaker_never_opens_the_s26_or_gate_judge_breaker(self):
        import gate_judge
        from provider_resilience import CircuitState
        ap._S27_BREAKER = None
        d._S26_BREAKER = None
        gate_judge._GATE_BREAKER = None
        try:
            own = ap._s27_breaker()
            self.assertIsNot(own, gate_judge._gate_breaker())
            self.assertIsNot(own, d._s26_breaker())
            for _ in range(20):
                result = asyncio.run(ap.request_reading(Q10, P10, REPLY10, config=_config(),
                                                        transport=_Transport(status=500)))
                self.assertIsNone(result.letters)
            self.assertEqual(own.state, CircuitState.OPEN)
            self.assertEqual(gate_judge._gate_breaker().state, CircuitState.CLOSED)
            self.assertEqual(d._s26_breaker().state, CircuitState.CLOSED)
        finally:
            ap._S27_BREAKER = None
            d._S26_BREAKER = None
            gate_judge._GATE_BREAKER = None

    def test_default_timeout_is_one_point_two_seconds(self):
        self.assertEqual(ap.READING_TIMEOUT_SEC, 1.2)
        self.assertEqual(ap.request_reading.__kwdefaults__["timeout_sec"], 1.2)


class TestSwitch(unittest.TestCase):
    def test_flag_needs_master_and_s26(self):
        base = {"PHONE_M036_BUNDLE": "on", "PHONE_DOUBT_PART_ASK": "on", "PHONE_MISSED_ANSWER_REPAIR": "on",
                "PHONE_REPEAT_PRESENCE_REPAIR": "on", "PHONE_REPAIR_BUDGET": "on", "PHONE_GENERAL_FOLLOWUPS": "on",
                ap.FLAG: "on"}
        from unittest.mock import patch
        with patch.dict(os.environ, base, clear=False):
            self.assertTrue(ap.auto_parts_enabled())
        for name in ("PHONE_M036_BUNDLE", "PHONE_DOUBT_PART_ASK", ap.FLAG):
            with self.subTest(off=name), patch.dict(os.environ, {**base, name: "off"}, clear=False):
                self.assertFalse(ap.auto_parts_enabled())


if __name__ == "__main__":
    unittest.main()
