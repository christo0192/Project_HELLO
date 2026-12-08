"""M036 S27 fix round 2, G3: the worker side of the ONE plan-parts wire
contract. ``config/question-parts-wire.json`` is the API's real
``/assessment/consent-start`` body for a plan with parts (written and checked
by ``app/api/src/__tests__/question-parts-wire-contract.test.ts``); this feeds
the same file through ``PhoneAssessmentState.parse`` and asserts the same keys
end up with ``auto_parts``. A change on either side that breaks the hand-off
fails here or there."""

from __future__ import annotations

import json
import unittest
from pathlib import Path

import phone
import phone_auto_parts as ap

WIRE = Path(__file__).resolve().parents[3] / "config" / "question-parts-wire.json"


class TestWireContract(unittest.TestCase):
    def setUp(self):
        self.body = json.loads(WIRE.read_text(encoding="utf-8"))
        self.state = phone.PhoneAssessmentState.parse(self.body)

    def test_the_plan_parses(self):
        self.assertTrue(self.state.ok)
        self.assertEqual([q.key for q in self.state.questions],
                         [q["key"] for q in self.body["plan"]["questions"]])

    def test_the_same_keys_carry_auto_parts(self):
        on_wire = [q["key"] for q in self.body["plan"]["questions"] if q.get("parts")]
        parsed = [q.key for q in self.state.questions if q.auto_parts]
        self.assertEqual(parsed, on_wire)
        self.assertTrue(on_wire, "the contract fixture must carry parts")
        self.assertFalse(any(q.auto_parts_dropped for q in self.state.questions), "nothing dropped")

    def test_labels_kinds_and_links_arrive_unchanged(self):
        wire = {q["key"]: q["parts"]["items"] for q in self.body["plan"]["questions"] if q.get("parts")}
        for question in self.state.questions:
            if question.key not in wire:
                continue
            back = [{"label": p.label, "kind": p.kind,
                     **({"when": {"part": p.when_part, "answer": p.when_answer}} if p.when_part else {}),
                     **({"hints": p.hints} if p.hints else {})}
                    for p in question.auto_parts]
            self.assertEqual(back, wire[question.key], question.key)

    def test_both_versions_arrive(self):
        """K8: the contract carries a qp3 question (with hints) and a qp2 one."""
        versions = {q["key"]: q["parts"]["v"] for q in self.body["plan"]["questions"] if q.get("parts")}
        self.assertEqual(versions, {"q10": "qp3", "q4": "qp2"})
        hinted = {q.key: [p.hints for p in q.auto_parts] for q in self.state.questions if q.auto_parts}
        self.assertTrue(all(hinted["q10"]))
        self.assertEqual(hinted["q4"], [None, None])

    def test_the_plan_line_would_report_them(self):
        total, with_parts, eligible, dropped = ap.plan_parts_summary(self.state.questions)
        self.assertEqual((total, with_parts, eligible, dropped), (3, 2, 2, 0))


if __name__ == "__main__":
    unittest.main()
