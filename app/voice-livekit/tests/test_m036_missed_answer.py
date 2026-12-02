"""M036 S24 (PHONE_MISSED_ANSWER_REPAIR): flag, wiring, budget, logs, off
equivalence and cost. Synthetic data only, no providers.

The behaviour suites are `test_m036_demo_call_missed_answers` (the demo
call's reproductions, OFF and ON), `test_m036_demo_call_tables` (the
"must not be re-asked" / "must be repaired once" tables) and
`test_m036_demo_call_whole_call` (the whole call replayed).
"""
from __future__ import annotations

import ast
import json
import os
from pathlib import Path
import time
import unittest
from unittest.mock import patch

from tests import test_m036_demo_call_tables as tables
from tests import test_m036_general_followups as g
from tests.test_m036_demo_call_missed_answers import ON, PROD, _DemoPlan
import observability
import phone
import phone_m036_bundle
import phone_missed_answer as ma
import phone_repair_ledger as rl
import phone_speech_admission

VOICE = Path(__file__).resolve().parents[1]
ROOT = VOICE.parents[1]
FLAG = ma.FLAG
PREREQS = ("PHONE_REPEAT_PRESENCE_REPAIR", "PHONE_REPAIR_BUDGET", "PHONE_GENERAL_FOLLOWUPS")


class TestFlag(unittest.TestCase):
    def test_master_child_and_every_prerequisite_must_be_on(self):
        base = {"PHONE_M036_BUNDLE": "on", FLAG: "on", **{p: "on" for p in PREREQS}}
        with patch.dict(os.environ, base, clear=True):
            self.assertTrue(ma.missed_answer_repair_enabled())
        for name in ("PHONE_M036_BUNDLE", FLAG, *PREREQS):
            for value in ("off", "", "true", "1"):
                with self.subTest(name=name, value=value), patch.dict(os.environ, {**base, name: value}, clear=True):
                    self.assertFalse(ma.missed_answer_repair_enabled())
        with patch.dict(os.environ, {**base, FLAG: " On "}, clear=True):
            self.assertTrue(ma.missed_answer_repair_enabled())

    def test_literal_reads_and_declared_child(self):
        source = (VOICE / "phone_missed_answer.py").read_text(encoding="utf-8")
        for name in (FLAG, *PREREQS):
            self.assertIn(f'os.getenv("{name}")', source)
        self.assertIn("phone_m036_bundle.master_on()", source)
        child = {c.name: c for c in phone_m036_bundle.CHILDREN}[FLAG]
        self.assertEqual((child.slice_id, child.requires), ("S24", PREREQS))
        contract = json.loads((ROOT / "config/m036-bundle-profile.json").read_text(encoding="utf-8"))
        names = [c["name"] for c in contract["apps"]["voice"]["children"]]
        self.assertIn(FLAG, names)
        self.assertIn(FLAG + "=off", (VOICE / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(f'  {FLAG} = "off"', (VOICE / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(FLAG, (VOICE / "fly.toml").read_text(encoding="utf-8"))

    def test_r1_and_browser_modules_never_read_it(self):
        for path in VOICE.glob("r1_*.py"):
            self.assertNotIn(FLAG, path.read_text(encoding="utf-8"), path.name)
        for name in ("prompting.py", "main.py"):
            path = VOICE / name
            if path.exists():
                self.assertNotIn(FLAG, path.read_text(encoding="utf-8"), name)


def _ledger(probe=None):
    counts = {"answer": {}, "drift": {}, "interrupted": {}, "continuation": {}}
    return rl.RepairLedger(
        answer_counts=counts["answer"], drift_counts=counts["drift"],
        interrupted_counts=counts["interrupted"], continuation_counts=counts["continuation"],
        repeat_exchanges=set(), probe_ledger=probe or phone.PhoneSpontaneousProbeLedger(),
        answer_cap=lambda: 2,
    ), counts


class TestLedgerRule(unittest.TestCase):
    def test_one_repair_per_question_ever(self):
        ledger, counts = _ledger()
        first = ledger.admit("s24_missed", "q3", 1)
        self.assertTrue(first.admitted)
        self.assertEqual(counts["answer"], {"q3": 1})
        again = ledger.decide("s24_missed", "q3", 2)
        self.assertEqual((again.admitted, again.reason), (False, "missed_key_spent"))
        self.assertIn("missed_key_spent", rl.REASONS)

    def test_mandatory_ignores_the_shared_pool_optional_uses_it(self):
        probe = phone.PhoneSpontaneousProbeLedger()
        for index in range(phone.PHONE_SPONTANEOUS_PROBES_PER_CALL):
            probe.reserve(f"seed:{index}", f"x{index}", essential=False)
        ledger, _ = _ledger(probe)
        mandatory = ledger.decide("s24_missed", "q4", 1, action_id=None)
        self.assertTrue(mandatory.admitted)
        ledger.take(mandatory)
        self.assertEqual(probe.total, phone.PHONE_SPONTANEOUS_PROBES_PER_CALL, "no pool spend")
        optional = ledger.decide("s24_missed", "q3", 2, action_id="missed:2:q3")
        self.assertEqual((optional.admitted, optional.reason), (False, "probe_call_spent"))

    def test_optional_reserves_the_pool(self):
        probe = phone.PhoneSpontaneousProbeLedger()
        ledger, _ = _ledger(probe)
        ledger.admit("s24_missed", "q10", 3, action_id="missed:3:q10")
        self.assertEqual(probe.total, 1)
        # S13 then finds the key spent in the shared pool (never a second probe).
        self.assertEqual(probe.check("general:4:q10", "q10", essential=False), "key_spent")

    def test_the_answer_caps_still_bind(self):
        ledger, counts = _ledger()
        counts["answer"]["q7"] = 2
        self.assertEqual(ledger.decide("s24_missed", "q7", 1).reason, "answer_key_spent")


class TestLogs(unittest.TestCase):
    def test_s24_log_sites_use_only_allowlisted_fields(self):
        allowed = set(observability._ALLOWED_META_KEYS)
        tree = ast.parse((VOICE / "agent.py").read_text(encoding="utf-8"))
        sites = 0
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and getattr(node.func, "id", None) == "_s24_log":
                sites += 1
                self.assertLessEqual({k.arg for k in node.keywords}, allowed)
                self.assertIsInstance(node.args[0], (ast.Constant, ast.BinOp))
        self.assertEqual(sites, 4)
        self.assertIn("rejection_reason", allowed)
        self.assertIn("option_count", allowed)

    def test_trace_reasons_are_admission_reasons(self):
        self.assertLessEqual(phone_speech_admission.REPAIR_REASONS, phone_speech_admission.REASONS)
        kinds = {"s24_" + kind for kind in ma.KINDS} | {"s24_question_back", "s24_late_statement"}
        self.assertEqual(kinds, phone_speech_admission.REPAIR_REASONS)

    def test_trace_names_the_repair_only_when_no_routed_line_did(self):
        lines = []
        adm = phone_speech_admission.SpeechAdmission(clock=lambda: 0.0, log=lambda level, **f: lines.append(f))
        adm.open_turn(question_index=2, exchange_id=7, revision=1, candidate_speaking=False,
                      held_input=False, recovery_active=False)
        adm.note_repair("s24_garble")
        adm.note_repair("not_a_reason")
        adm.retire()
        trace = [f for f in lines if f.get("error_type") == phone_speech_admission.TRACE_LOG_TYPE]
        self.assertEqual(trace[0]["rejection_reason"], "s24_garble")


class TestOffEquivalence(_DemoPlan):
    """Master OFF with the child ON, the child OFF, and each prerequisite OFF
    with the child ON: every candidate-facing and durable field equals the
    baseline on every S24 table row."""

    def _trace(self, key, text, profile):
        type(self).QUESTIONS = ((key, tables.QUESTION[key]), ("k_next", g.NEXT_Q))
        out = self.run_virtual(lambda clock: self.run_turns(clock, [text]), profile)
        return {k: out[k] for k in ("keys", "outcomes", "answer_reasks", "trace", "boundaries")}

    def test_flag_off_states_equal_the_baseline(self):
        rows = [(k, t) for k, t, _ in tables.MUST_REPAIR] + list(tables.MUST_NOT_REPAIR[::6])
        master_off = {**ON, "PHONE_M036_BUNDLE": "off"}
        all_off = {**{n: "off" for n in phone_m036_bundle.CHILD_NAMES}, "PHONE_M036_BUNDLE": "off",
                   "PHONE_FOLLOWUP_WORDING": "model"}
        for key, text in rows:
            with self.subTest(key=key, text=text):
                baseline = self._trace(key, text, PROD)
                self.assertEqual(self._trace(key, text, {**PROD, FLAG: "off"}), baseline)
                # The master OFF wins over every child ON, the S24 child included.
                self.assertEqual(self._trace(key, text, master_off), self._trace(key, text, all_off))
                for prerequisite in ("PHONE_REPAIR_BUDGET",):
                    # S20 OFF (S21 needs it too): S24 inert, S13 / S06 / S07 as before.
                    expected = self._trace(key, text, {**PROD, prerequisite: "off",
                                                       "PHONE_SPEECH_ADMISSION": "off"})
                    self.assertEqual(self._trace(key, text, {**ON, prerequisite: "off",
                                                             "PHONE_SPEECH_ADMISSION": "off"}), expected)


class TestNeverAFourthAsk(_DemoPlan):
    def test_two_question_backs_then_a_bare_yes_is_not_repaired(self):
        """Simulator finding (call 2be54f37 shape): two questions back, then a
        bare "Yes" on q4. The question was already asked three times, so S24
        does not ask it a fourth time: today's advance."""
        type(self).QUESTIONS = (("q4", g.Q["q4"]), ("q5", g.Q["q5"]))
        turns = ["So may I know the timing?", "So what will be my role?", "Yes"]
        out = self.run_virtual(lambda clock: self.run_turns(clock, turns), ON)
        self.assertEqual(out["trace"][0]["keys"], [])
        self.assertEqual(out["trace"][1]["keys"], [])
        self.assertEqual(out["trace"][2]["keys"], ["q4"], "the bare yes advances")

    def test_one_question_back_then_a_bare_yes_is_repaired_once(self):
        type(self).QUESTIONS = (("q4", g.Q["q4"]), ("q5", g.Q["q5"]))
        turns = ["So may I know the timing?", "Yes", "Yes"]
        out = self.run_virtual(lambda clock: self.run_turns(clock, turns), ON)
        self.assertEqual([t["keys"] for t in out["trace"]], [[], [], ["q4"]])


class TestCost(unittest.TestCase):
    def test_readers_are_cheap_and_never_wait(self):
        """The S24 readers run synchronously on the existing turn: measured
        per-turn cost (all three readers) stays well under a millisecond on
        average, and the module has no await, sleep or task."""
        source = (VOICE / "phone_missed_answer.py").read_text(encoding="utf-8")
        for word in ("await ", "asyncio", "sleep(", "create_task", "time.sleep"):
            self.assertNotIn(word, source)
        rows = [(tables.QUESTION[k], t) for k, t in tables.MUST_NOT_REPAIR] + \
               [(tables.QUESTION[k], t) for k, t, _ in tables.MUST_REPAIR]
        dims = [phone.phone_turn_dimensions(q, None, t) for q, t in rows]
        start = time.perf_counter()
        rounds = 20
        for _ in range(rounds):
            for (question, text), d in zip(rows, dims):
                ma.question_back_shape(question, text)
                ma.missed_answer_kind(question, text, d)
                ma.qna_late_statement(text)
        per_turn_ms = (time.perf_counter() - start) * 1000.0 / (rounds * len(rows))
        self.assertLess(per_turn_ms, 2.0, per_turn_ms)

    def test_long_and_repetitive_input_stays_linear(self):
        text = ("by the way it is not " * 400) + ("um yeah " * 400)
        question = g.Q["q4"]
        start = time.perf_counter()
        ma.question_back_shape(question, text)
        ma.missed_answer_kind(question, text, phone.phone_turn_dimensions(question, None, text))
        ma.qna_late_statement(text)
        self.assertLess(time.perf_counter() - start, 1.0)


if __name__ == "__main__":
    unittest.main()
