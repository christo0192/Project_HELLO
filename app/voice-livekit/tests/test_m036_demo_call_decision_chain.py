"""2026-12-02 demo call RCA: the per-turn decision chain as it is TODAY.

These pins record, with synthetic lines of the call's shapes, exactly which
predicate decided each missed question with S24 (PHONE_MISSED_ANSWER_REPAIR)
OFF (the inherited readers, unchanged by S24), and `TestWithS24` records the
flag-ON expectation of the same chain.
Pure reads only: no coordinator, no provider, no environment beyond the
production profile.
"""
from __future__ import annotations

import os
from pathlib import Path
import re
import unittest
from unittest.mock import patch

from tests import test_m036_demo_call_missed_answers as demo
import agent as agent_mod
import phone
import phone_missed_answer
import phone_question_slots as slots
import phone_warm_facts

Q = demo.Q
#: (question key, synthetic reply) for every reply the bot moved past.
MISSED = (
    ("q3", demo.CORRECTION),
    ("q4", demo.BARE_YES),
    ("q6", demo.DEFLECTION),
    ("q10", demo.GARBLED),
)
#: The q8 text as stored in the call's plan (cut short at "move ahead?").
STORED_Q8 = "What is your notice period, and if things move ahead?"
WORKER = Path(agent_mod.__file__).resolve().parent


class TestTodayAnswerGateVersusRow(unittest.TestCase):
    def test_gate_says_answered_while_the_commit_records_unanswered(self):
        """The answer gate re-asks only a NONANSWER (agent.py answer gate);
        `phone_answer_disposition` returns ANSWERED for any substantive turn
        that is not a question / clarification / decline, whatever its topic.
        The row's `asked_unanswered` is derived at commit time only
        (`_phone_boundary_disposition`) and drives nothing live."""
        with patch.dict(os.environ, demo.PROD):
            for key, text in MISSED:
                with self.subTest(key=key):
                    dims = phone.phone_turn_dimensions(Q[key], None, text)
                    self.assertEqual(dims["disposition"], phone.PHONE_ANSWER_ANSWERED)
                    self.assertFalse(dims["answer_evidence"])
                    self.assertFalse(dims["candidate_question"])
                    self.assertEqual(dims["topic_relation"], "unrelated")
                    row = agent_mod._phone_boundary_disposition({
                        "ask_delivered": True,
                        "answer_disposition": dims["disposition"],
                        "topic_relation": dims["topic_relation"],
                        "answer_evidence": dims["answer_evidence"],
                    })
                    self.assertEqual(row, "asked_unanswered")

    def test_a_question_mark_alone_opens_the_return_to_the_open_question(self):
        """The "answer their question, then ask the SAME question" path exists
        (the answer gate's NONANSWER re-ask with its answer-first lead), but
        it is reached only when the turn reads as a question. The same words
        with an STT '?' would have re-asked q6; without it they advance."""
        plain = phone.phone_turn_dimensions(Q["q6"], None, demo.DEFLECTION)
        asked = phone.phone_turn_dimensions(Q["q6"], None, demo.DEFLECTION[:-1] + "?")
        self.assertEqual(plain["disposition"], phone.PHONE_ANSWER_ANSWERED)
        self.assertFalse(plain["candidate_question"])
        self.assertEqual(asked["disposition"], phone.PHONE_ANSWER_NONANSWER)
        self.assertTrue(asked["candidate_question"])

    def test_an_explicit_deferral_is_read_as_an_answer(self):
        dims = phone.phone_turn_dimensions(Q["q6"], None, "I will tell you that later.")
        self.assertEqual(dims["disposition"], phone.PHONE_ANSWER_ANSWERED)


class TestTodayRepairMechanismsAbstain(unittest.TestCase):
    def test_s07_covers_only_pay_and_notice_and_abstains_on_the_deflection(self):
        for key in ("q3", "q4", "q10"):
            self.assertIsNone(phone.phone_essential_objective_kind(Q[key]), key)
        self.assertEqual(phone.phone_essential_objective_kind(Q["q6"]), "compensation")
        self.assertIsNone(phone.phone_essential_repair_kind(Q["q6"], demo.DEFLECTION))
        tokens = re.findall(r"[a-z']+", demo.DEFLECTION.casefold())
        self.assertTrue([t for t in tokens if t in phone._ESSENTIAL_ABSTAIN_WORDS],
                        "S07 abstains on its own abstain-word list")

    def test_s13_abstains_on_every_missed_reply(self):
        for key, text in MISSED:
            with self.subTest(key=key):
                resolved = slots.resolve_question_spec(Q[key])
                self.assertIsNotNone(resolved)
                self.assertIsNone(slots.select_missing_slot(resolved, [text], Q[key]))
        # q3 / q4 / q10: every part UNCERTAIN ("nothing answered" -> abstain).
        for key, text in (("q3", demo.CORRECTION), ("q4", demo.BARE_YES), ("q10", demo.GARBLED)):
            statuses = {r.status for r in slots.evaluate_slots(slots.resolve_question_spec(Q[key]),
                                                               [text]).values()}
            self.assertEqual(statuses, {slots.UNCERTAIN}, key)
        # q6 is single-part: any non-empty reply "answers" it.
        q6 = slots.evaluate_slots(slots.resolve_question_spec(Q["q6"]), [demo.DEFLECTION])
        self.assertEqual({r.status for r in q6.values()}, {slots.ANSWERED})

    def test_the_plan_mandatory_flag_reaches_no_repair(self):
        """`mandatory: true` (q4, q6) is stored on PhonePlanQuestion; with S24
        OFF no gate reads it (the repair classes are text-derived: pay /
        notice). S24 is its one live reader, for its budget rule only."""
        self.assertFalse(phone.phone_is_mandatory_objective(Q["q4"]))
        self.assertFalse(phone.phone_is_compensation_objective(Q["q4"]))
        source = (WORKER / "agent.py").read_text(encoding="utf-8")
        self.assertIsNone(re.search(r"\.mandatory\b", source))
        readers = re.findall(r'getattr\(question, "mandatory"', source)
        self.assertEqual(len(readers), 1)
        body = source.split("def _s24_missed_turn(", 1)[1].split("\n    def ", 1)[0]
        self.assertIn('getattr(question, "mandatory"', body)

    def test_the_coverage_judge_reanchor_is_never_armed(self):
        """`coverage_reanchor` is read and cleared, never set to a key (the
        arm was removed in #199): a judge 'not covered' never re-asks live."""
        source = (WORKER / "agent.py").read_text(encoding="utf-8")
        writes = re.findall(r'coverage_reanchor\["question_key"\]\s*=\s*([^\n]+)', source)
        self.assertTrue(writes)
        self.assertEqual({w.strip() for w in writes}, {"None"})


class TestWithS24(unittest.TestCase):
    """The flag-ON expectation of the same chain (PHONE_MISSED_ANSWER_REPAIR)."""

    def test_each_missed_reply_has_its_repair(self):
        expected = {"q3": phone_missed_answer.CORRECTION, "q4": phone_missed_answer.BARE_BINARY,
                    "q6": None, "q10": phone_missed_answer.GARBLE}
        for key, text in MISSED:
            with self.subTest(key=key):
                dims = phone.phone_turn_dimensions(Q[key], None, text)
                self.assertEqual(phone_missed_answer.missed_answer_kind(Q[key], text, dims), expected[key])
        # q6 is a question back (deferral + an unpunctuated question to the bot).
        self.assertEqual(phone_missed_answer.question_back_shape(Q["q6"], demo.DEFLECTION), "deferral")
        self.assertIsNone(phone_missed_answer.question_back_shape(Q["q3"], demo.CORRECTION))

    def test_the_closing_clarification_is_a_late_statement(self):
        self.assertTrue(phone_missed_answer.qna_late_statement(demo.LATE_CLARIFICATION))
        for text in ("When is the joining date", "What I want to know is the salary",
                     "when will I hear back", "What is the shift timing?"):
            self.assertFalse(phone_missed_answer.qna_late_statement(text), text)

    def test_the_q4_bare_yes_names_both_open_parts(self):
        parts = phone_missed_answer.bare_binary_open_parts(Q["q4"], demo.BARE_YES)
        self.assertEqual(parts, ("q4.prior_day_shift", "q4.office_ok"))


class TestTodayTimingAndClosing(unittest.TestCase):
    def test_s06_late_hold_applies_to_a_bare_sure_and_caps_at_six_seconds(self):
        """Candidate explanation (NOT proven) for q4's 6.8 s: S06 holds the
        commit of a bare acknowledgement while the candidate is speaking, up to
        6.0 s, and any non-repeat next final releases it unchanged."""
        self.assertTrue(phone.phone_repeat_late_hold_text(demo.BARE_YES))
        self.assertEqual(agent_mod.PHONE_REPEAT_LATE_HOLD_MAX_SEC, 6.0)
        self.assertEqual(agent_mod.PHONE_REPEAT_LATE_FINAL_GRACE_SEC, 2.0)

    def test_a_when_clause_is_a_question_shape_in_the_qna_phase(self):
        self.assertTrue(phone.phone_qna_question_directed(demo.LATE_CLARIFICATION))
        self.assertFalse(phone.phone_candidate_question_directed(demo.LATE_CLARIFICATION))

    def test_the_stored_q8_text_matches_no_slot_spec(self):
        """Side effect of the cut-short q8 template: S13 / S23 evaluators and
        S09's dated rewrite do not recognise it (q8 was answered on the call)."""
        self.assertIsNone(slots.resolve_question_spec(STORED_Q8))
        self.assertFalse(phone_warm_facts.phone_objective_has_dated_start(STORED_Q8))


if __name__ == "__main__":
    unittest.main()
