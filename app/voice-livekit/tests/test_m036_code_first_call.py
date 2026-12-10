"""M036 S27 code-first (2026-12-08): the launch value PHONE_AUTO_PARTS_READING=code
through the REAL coordinator, plus K6 (hints never reach a model) and K7 (one
content-free line per decision).

* A part the code reader finds clearly missing is asked at once, with no
  request; a turn it cannot tell moves on with zero added pause; the reading
  is never called in ``code`` mode.
* K6: no hint word reaches the reading body, any S27 instruction, the casual
  rider or the instructions of a whole call.
* D2: a reply to a question back counts as held words only when it carries a
  given part; the words of a turn the code reader finds nothing in do not.
"""

from __future__ import annotations

import json
import unittest
from unittest.mock import AsyncMock, patch

import phone_auto_parts as ap
import phone_casual_acks
import phone_part_gates as gates
from tests.test_m036_auto_question_parts_call import (
    AUTO_MARK, FIXTURE, ON_CODE, Q, TURN, _S27Call, asks, plan_of,
)

HINT_ONLY_WORDS = ("rupees", "dials", "hrs", "mins", "hints", "units", "cues", "category")


def decisions(out):
    return [(l["error_category"], l.get("schema")) for l in out["s27_log"]
            if l["error_category"].startswith(("code_", "model_"))]


class TestCodeLaunchValue(_S27Call):
    SCRIPT = (
        ("q1", TURN[5]),
        ("q10", TURN[9]),
        ("q10", "Mostly data science and full stack courses, around one lakh each."),
        ("q2", TURN[13]),
        ("q2", "My monthly target was ten enrolments."),
        ("q3", TURN[17]),
        ("q3", "Around eighty calls a day."),
        ("q11", "I was the top seller of my team two quarters in a row."),
    )

    def test_owner_call_in_code_mode(self):
        reading = AsyncMock(side_effect=AssertionError("no reading in code mode"))
        with patch.object(ap, "request_reading", reading):
            out = self.run27(ON_CODE, self.SCRIPT)
        self.assertEqual(reading.call_count, 0)
        self.assertEqual(out["keys"], ["q1", "q10", "q2", "q3", "q11"])
        got = asks(out)
        self.assertEqual(set(got), {TURN[9], TURN[13], TURN[17]})
        self.assertIn("which courses they sold; and the average ticket size for each course", got[TURN[9]])
        self.assertIn("how many calls they handled each day", got[TURN[17]])
        self.assertNotIn("their average talk time", got[TURN[17]].split(AUTO_MARK)[1].split(".")[0])
        # Review V1: q2's vague "good target ... performing well" reads the target missing.
        self.assertIn("what sales targets they were given", got[TURN[13]])
        self.assertEqual([d for d in decisions(out) if d[0] != "code_all_given"][:3], [
            ("code_ask", "g1.m2.u0.n0"), ("code_ask", "g0.m1.u1.n0"), ("code_ask", "g1.m1.u0.n0")])
        # K6: no hint word in any instruction of the call.
        for step in out["trace"]:
            for word in HINT_ONLY_WORDS:
                self.assertNotIn(word, step["instructions"].lower(), word)

    def test_complete_answers_are_all_given_in_code(self):
        script = (
            ("q1", TURN[5]),
            ("q10", "Yes, I sold data science courses at around one lakh each."),
            ("q3", "My average talk time was three hours and I made around eighty calls a day."),
            ("q11", "Top seller twice."),
        )
        out = self.run27(ON_CODE, script, plan=plan_of(("q1", "q10", "q3", "q11")))
        self.assertEqual(out["auto"], [])
        self.assertEqual(out["readings"], [])
        self.assertEqual([d for d, _ in decisions(out)], ["code_all_given", "code_all_given"])

    def test_the_rollback_value_reads_only_the_unsure_turn(self):
        out = self.run27({**ON_CODE, "PHONE_AUTO_PARTS_READING": "model"}, (
            ("q2", "I always hit my target."), ("q2", "Ten enrolments a month."), ("q11", "Top.")),
            lambda q, r: "M A", plan=plan_of(("q2", "q11")))
        self.assertEqual([q for q, _ in out["readings"]], [Q["q2"]])
        self.assertEqual(len(out["auto"]), 1)


class TestHeldWordsD2(_S27Call):
    def test_a_question_back_with_a_part_counts_one_without_does_not(self):
        plan = plan_of(("q3", "q11"))
        counted = self.run27(ON_CODE, (
            ("q3", "My talk time was forty minutes, but first, can you tell me the salary for this role?"),
            ("q3", "And around eighty calls a day."), ("q11", "Top.")), plan=plan)
        self.assertEqual(decisions(counted)[-1], ("code_all_given", "g2.m0.u0.n0"))
        self.assertEqual(counted["auto"], [])
        empty = self.run27(ON_CODE, (
            ("q3", "Before that, can you tell me the salary for this role?"),
            ("q3", "And around eighty calls a day."), ("q3", "About forty minutes."), ("q11", "Top.")), plan=plan)
        # The question back carried no part: only the calls are held, the talk time is asked.
        self.assertEqual(decisions(empty)[0], ("code_ask", "g1.m1.u0.n0"))
        self.assertEqual(len(empty["auto"]), 1)


class TestHintsNeverReachAModelK6(unittest.TestCase):
    def test_reading_body_and_instructions_carry_no_hint(self):
        q10 = next(row for row in FIXTURE["plan"] if row["key"] == "q10")
        ok, parts = gates.validate_parts(q10["text"], q10["parts"]["items"])
        self.assertTrue(ok)
        self.assertTrue(all(p.hints for p in parts))
        body = json.dumps(ap.build_reading_body(q10["text"], parts, "Yes, Python courses.", "m"))
        texts = [body, phone_casual_acks.CASUAL_DOUBT_TEXT]
        for indexes in ([0], [1], [2], [1, 2], [0, 1, 2]):
            texts.append(ap.instruction_for(parts, indexes) or "")
        for text in texts:
            for word in ("rupees", "thousand", "ticket\"", "average\"", "hints", "units", "cues", "category"):
                self.assertNotIn(word, text.lower(), (word, text[:80]))


if __name__ == "__main__":
    unittest.main()
