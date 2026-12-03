"""The ONE combined S24 + S25 provider evaluation tool: its spend guard and an
offline smoke run (no network, no key, no provider).

Owner decision 2026-12-02: hard cap 5 USD in total, the tool refuses to start
without an explicit cap and stops itself at 4.50 USD of measured spend.
"""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from tools import m036_combined_eval as ev  # noqa: E402


def _budget(tmp, *, cap=1.0, stop=0.9, balances=None, prices=(1.0, 1.0)):
    values = list(balances or [10.0])

    def balance():
        return values.pop(0) if len(values) > 1 else values[0]
    return ev.Budget(cap=cap, stop=stop, prices=prices, ledger=Path(tmp) / "spend.json", balance=balance)


class TestRefusals(unittest.TestCase):
    def test_run_refuses_without_an_explicit_cap(self):
        with self.assertRaises(SystemExit):
            ev.main(["run", "--switch", "PHONE_CASUAL_ACKS", "--out", "x", "--dry-run"])

    def test_cap_and_stop_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            for cap, stop in ((5.01, 4.5), (0, 0.1), (-1, 0.1), (5.0, 4.6), (1.0, 1.0), (1.0, 0)):
                with self.subTest(cap=cap, stop=stop), self.assertRaises(SystemExit):
                    _budget(tmp, cap=cap, stop=stop)
            self.assertEqual(_budget(tmp, cap=5.0, stop=4.5).stop, 4.5)

    def test_no_balance_no_start(self):
        with tempfile.TemporaryDirectory() as tmp, self.assertRaises(SystemExit):
            ev.Budget(cap=1.0, stop=0.9, prices=(1, 1), ledger=Path(tmp) / "s.json", balance=lambda: None)

    def test_a_switch_the_bundle_does_not_declare_is_refused(self):
        with self.assertRaises(SystemExit):
            ev.arms(["PHONE_NOT_A_CHILD"])
        with self.assertRaises(SystemExit):
            ev.arms([])
        arms = ev.arms(["PHONE_CASUAL_ACKS"])
        self.assertEqual(arms["both_off"]["PHONE_CASUAL_ACKS"], "off")
        self.assertEqual(arms["both_on"]["PHONE_CASUAL_ACKS"], "on")
        # Everything else is the shipped profile in both arms.
        rest = lambda arm: {k: v for k, v in arm.items() if k != "PHONE_CASUAL_ACKS"}  # noqa: E731
        self.assertEqual(rest(arms["both_off"]), rest(arms["both_on"]))
        self.assertEqual(arms["both_on"]["PHONE_BULBUL_V4"], "off")
        self.assertEqual(arms["both_on"]["PHONE_FOLLOWUP_WORDING"], "model")


class TestStops(unittest.TestCase):
    def test_the_estimate_stops_before_the_stop_line(self):
        with tempfile.TemporaryDirectory() as tmp:
            budget = _budget(tmp, cap=1.0, stop=0.5, prices=(100_000.0, 0.0))
            sent = 0
            with self.assertRaises(ev.BudgetStop):
                for _ in range(100):
                    budget.before_request(30)
                    budget.after_request({"prompt_tokens": 1000, "completion_tokens": 0})
                    sent += 1
            self.assertLess(budget.measured(), 0.5)
            self.assertTrue(json.loads((Path(tmp) / "spend.json").read_text())["stopped_at_budget"])

    def test_the_balance_drop_counts_when_it_is_larger(self):
        with tempfile.TemporaryDirectory() as tmp:
            # Start 10.0; the periodic read shows 9.05 (0.95 spent, more than the estimate).
            budget = _budget(tmp, cap=1.0, stop=0.9, balances=[10.0] + [9.05] * 50, prices=(0.0, 0.0))
            with self.assertRaises(ev.BudgetStop):
                for _ in range(ev.BALANCE_EVERY + 2):
                    budget.before_request(0)
                    budget.after_request({})
            self.assertGreaterEqual(budget.measured(), 0.9)

    def test_the_plan_is_sized_for_about_three_dollars(self):
        estimate = ev.estimate(3)
        self.assertLessEqual(estimate["estimated_usd_at_conservative_prices"], 3.2)
        self.assertGreater(estimate["generation_requests"], 500)


class TestMeasures(unittest.TestCase):
    def test_the_repair_measure_reads_s24_own_log_codes(self):
        import re
        pattern = re.compile(ev.S24_REPAIR_LOG, re.I)
        for category in ("missed_repair_correction", "missed_repair_garble", "missed_repair_bare_binary",
                         "question_back_deferral", "question_back_indirect"):
            self.assertTrue(pattern.search("phone_missed_answer " + category), category)
        for line in ("phone_missed_answer missed_refused", "phone_missed_answer late_statement",
                     "phone_casual_acks permitted_question_back", "phone_general_followup general_hold"):
            self.assertFalse(pattern.search(line), line)

    def test_an_ask_after_a_bare_yes_no_is_its_own_class(self):
        import re

        def turn(i, q, text, complete=True, bare=False, logs=()):
            return {"index": i, "asked_index": q, "candidate": text, "candidate_complete": complete,
                    "candidate_bare_yes_no": bare, "kind": "reply", "spoken": "Ok. What else?",
                    "permitted": False, "logs": list(logs), "id": str(i)}
        call = {"turns": [
            turn(0, 3, "Sure.", complete=False, bare=True,
                 logs=[("phone_missed_answer", "missed_repair_bare_binary")]),
            turn(1, 3, "Yes, day shifts, and the office is fine."),
            turn(2, 4, "Two years each."),
            turn(3, 4, "I already said two years."),
        ], "commits": [{"key": "q4"}, {"key": "q5"}], "plan_size": 5}
        out = ev.measures([call], {}, re.compile(ev.S24_REPAIR_LOG))
        self.assertEqual(out["asks_after_bare_yes_no_two_part"], 1)
        self.assertEqual(out["reasks_after_plain_complete_answer"], 1)  # q5 only
        self.assertEqual(out["missed_answer_repairs_fired"], 1)
        self.assertEqual(out["repairs_then_answered"], 1)

    def test_the_scenario_bare_yes_is_marked(self):
        scenario = next(s for s in ev.SCENARIOS if s.name == "bare_yes_two_part")
        self.assertTrue(scenario.replies[3][0].bare_yes_no)
        self.assertFalse(scenario.replies[3][1].bare_yes_no)


class TestOfflineSmoke(unittest.TestCase):
    def test_a_dry_run_produces_one_report_for_both_arms(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "run"
            ev.main(["run", "--dry-run", "--cap-usd", "1", "--switch", "PHONE_CASUAL_ACKS",
                     "--samples", "1", "--scenario", "place_far", "--out", str(out)])
            report = json.loads((out / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(set(report["arms"]), {"both_off", "both_on"})
            on, off = report["arms"]["both_on"], report["arms"]["both_off"]
            self.assertEqual(off["permitted_turns"], 0)
            self.assertGreater(on["permitted_turns"], 0)
            self.assertEqual(on["question_in_same_reply_pct"], 100.0)
            calls = [json.loads(l) for l in (out / "calls.jsonl").read_text(encoding="utf-8").splitlines()]
            self.assertTrue(all(t.get("node_error") is None for c in calls for t in c["turns"]
                                if t.get("kind") == "reply"))
            self.assertTrue((out / "report.md").exists())


if __name__ == "__main__":
    unittest.main()
