"""M036 S20 (PHONE_REPAIR_BUDGET): the shared repair ledger. No providers.

Part 1: the pure ledger (rules, coalescing, pools, one predicate, verdicts).
Part 2 (below): the real native coordinator on the S12 virtual clock, with
flag-off arms that must equal the baseline trace.
"""
from __future__ import annotations

import ast
import os
from pathlib import Path
import unittest
from unittest.mock import MagicMock, patch

import phone
import phone_repair_ledger as rl

FLAG = "PHONE_REPAIR_BUDGET"
VOICE = Path(__file__).resolve().parents[1]


def _ledger(cap=2, **seed):
    counters = {name: dict(seed.get(name, {})) for name in ("answer", "drift", "interrupted", "continuation")}
    repeats: set[int] = set()
    probe = phone.PhoneSpontaneousProbeLedger()
    log = MagicMock()
    ledger = rl.RepairLedger(
        answer_counts=counters["answer"], drift_counts=counters["drift"],
        interrupted_counts=counters["interrupted"], continuation_counts=counters["continuation"],
        repeat_exchanges=repeats, probe_ledger=probe, answer_cap=lambda: cap, log=log,
    )
    return ledger, counters, repeats, probe, log


class TestFlag(unittest.TestCase):
    def test_literal_flag_requires_master_and_child(self):
        for master in (None, "", "off", "on", " ON "):
            for child in (None, "", "off", "1", "on", " On "):
                env = {}
                if master is not None:
                    env["PHONE_M036_BUNDLE"] = master
                if child is not None:
                    env[FLAG] = child
                with self.subTest(master=master, child=child), patch.dict(os.environ, env, clear=True):
                    expected = (master or "").strip().lower() == "on" and (child or "").strip().lower() == "on"
                    self.assertEqual(rl.repair_budget_enabled(), expected)

    def test_literal_read_is_scanner_visible(self):
        source = (VOICE / "phone_repair_ledger.py").read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_REPAIR_BUDGET")', source)
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)

    def test_module_is_synchronous_and_clockless(self):
        tree = ast.parse((VOICE / "phone_repair_ledger.py").read_text(encoding="utf-8"))
        for node in ast.walk(tree):
            self.assertNotIsInstance(node, (ast.AsyncFunctionDef, ast.Await, ast.AsyncFor, ast.AsyncWith))
            if isinstance(node, ast.Import):
                self.assertFalse({a.name for a in node.names} & {"asyncio", "time", "threading"})
            if isinstance(node, ast.ImportFrom):
                self.assertNotIn(node.module, {"asyncio", "time", "threading"})
            if isinstance(node, ast.Call):
                name = getattr(node.func, "attr", getattr(node.func, "id", ""))
                self.assertNotIn(name, {"sleep", "create_task", "ensure_future", "call_later", "monotonic"})


class TestAnswerRules(unittest.TestCase):
    def test_answer_gate_keeps_its_cap_of_two(self):
        ledger, counters, *_ = _ledger()
        self.assertTrue(ledger.admit("answer_gate", "k1", 1).admitted)
        self.assertTrue(ledger.admit("answer_gate", "k1", 2).admitted)
        refused = ledger.admit("answer_gate", "k1", 3)
        self.assertFalse(refused.admitted)
        self.assertEqual(refused.reason, "answer_key_spent")
        self.assertEqual(counters["answer"], {"k1": 2})

    def test_cap_comes_from_answer_cap_only(self):
        ledger, counters, *_ = _ledger(cap=1)
        self.assertTrue(ledger.admit("answer_gate", "k1", 1).admitted)
        self.assertEqual(ledger.admit("answer_gate", "k1", 2).reason, "answer_key_spent")
        ledger0, *_ = _ledger(cap=0)
        self.assertFalse(ledger0.answer_open("k1"))

    def test_last_combined_slot_is_kept_for_delivery(self):
        # Review R2: delivery first (one interrupted re-ask), then answer
        # re-asks: one answer re-ask, and the last slot stays for delivery.
        ledger, counters, *_ = _ledger(interrupted={"k1": 1})
        self.assertTrue(ledger.admit("answer_gate", "k1", 1).admitted)
        refused = ledger.admit("answer_gate", "k1", 2)
        self.assertEqual(refused.reason, "answer_reserved_for_delivery")
        self.assertFalse(ledger.answer_open("k1"))
        # The delivery families keep today's ceiling of three.
        self.assertTrue(ledger.admit("drift", "k1", 3).admitted)
        self.assertEqual(ledger.admit("drift", "k1", 4).reason, "delivery_combined_spent")
        self.assertEqual(counters, {"answer": {"k1": 1}, "drift": {"k1": 1},
                                    "interrupted": {"k1": 1}, "continuation": {}})

    def test_answer_only_and_delivery_after_answer_flows_equal_today(self):
        ledger, counters, *_ = _ledger()
        self.assertTrue(ledger.admit("answer_gate", "k1", 1).admitted)
        self.assertTrue(ledger.admit("answer_gate", "k1", 2).admitted)
        # Delivery after two answer re-asks: today's combined < 3 still holds.
        self.assertTrue(ledger.admit("interrupted_inherited", "k1", 3).admitted)
        self.assertEqual(ledger.admit("interrupted_inherited", "k1", 4).reason, "interrupted_key_spent")

    def test_delivery_is_never_starved_by_answer_records(self):
        # Three answer records on k1 (gate x2, S07 elsewhere spent the call):
        # an unheard k1 ask keeps today's delivery allowance.
        ledger, *_ = _ledger()
        ledger.admit("answer_gate", "k1", 1)
        ledger.admit("answer_gate", "k1", 2)
        ledger.admit("answer_gate", "k2", 3)
        self.assertTrue(ledger.decide("guard_unheard_continuation", "k1", 4).admitted)

    def test_per_call_answer_ceiling_is_logged_never_enforced_on_the_gate(self):
        ledger, _, _, _, log = _ledger()
        for i, key in enumerate(("k2", "k3", "k4"), start=1):
            self.assertTrue(ledger.admit("answer_gate", key, i).admitted)
        verdict = ledger.admit("answer_gate", "k6", 9)
        self.assertTrue(verdict.admitted, "R3: a fourth answer re-ask is not refused in v1")
        reasons = [c.kwargs["rejection_reason"] for c in log.call_args_list]
        self.assertIn("answer_call_would_refuse", reasons)

    def test_probe_families_reserve_and_never_coalesce(self):
        ledger, counters, _, probe, _ = _ledger()
        v = ledger.admit("s07_essential", "k2", 5, action_id="essential:5:k2", essential=True)
        self.assertTrue(v.admitted)
        self.assertEqual(probe.spent_for("k2"), 1)
        again = ledger.decide("s07_essential", "k2", 5, action_id="essential:5:k2", essential=True)
        self.assertFalse(again.admitted)
        self.assertEqual(again.reason, "probe_already_reserved")
        self.assertEqual(counters["answer"], {"k2": 1})
        other = ledger.decide("s13_followup", "k2", 6, action_id="general:6:k2")
        self.assertEqual(other.reason, "probe_key_spent")


class TestCoalescing(unittest.TestCase):
    def test_same_exchange_same_group_spends_once(self):
        ledger, counters, *_ = _ledger()
        first = ledger.admit("answer_gate", "k1", 7)
        second = ledger.admit("answer_gate_coalesced", "k1", 7)
        self.assertTrue(first.admitted and not first.coalesced)
        self.assertTrue(second.admitted and second.coalesced)
        self.assertEqual(counters["answer"], {"k1": 1})
        self.assertEqual(len(ledger.records), 1)

    def test_coalesced_is_admitted_even_after_the_cap_is_spent(self):
        ledger, counters, *_ = _ledger()
        ledger.admit("answer_gate", "k1", 1)
        ledger.admit("answer_gate", "k1", 2)
        # A split fragment of exchange 2 re-authors the same re-ask.
        self.assertTrue(ledger.admit("answer_gate_coalesced", "k1", 2).coalesced)
        self.assertEqual(counters["answer"], {"k1": 2})

    def test_different_group_or_exchange_does_not_coalesce(self):
        ledger, counters, *_ = _ledger()
        ledger.admit("answer_gate", "k1", 1)
        self.assertFalse(ledger.admit("drift", "k1", 1).coalesced)
        self.assertFalse(ledger.admit("answer_gate", "k1", 2).coalesced)

    def test_requested_coalesces_per_exchange(self):
        ledger, counters, repeats, *_ = _ledger()
        first = ledger.admit("s06_repeat", "k1", 3)
        second = ledger.admit("s06_late_repeat", "k1", 3)
        self.assertFalse(first.coalesced)
        self.assertTrue(second.coalesced)
        self.assertEqual(repeats, {3})
        self.assertEqual(ledger.requested_for("k1"), 1)


class TestRequestedPool(unittest.TestCase):
    def test_requests_never_debit_the_answer_budget(self):
        ledger, counters, *_ = _ledger()
        ledger.admit("s06_repeat", "k1", 1)
        ledger.admit("s06_repeat", "k1", 2)
        self.assertEqual(counters["answer"], {})
        self.assertTrue(ledger.answer_open("k1"))
        self.assertEqual(ledger.admit("s06_repeat", "k1", 3).reason, "requested_key_spent")

    def test_requests_are_served_after_the_answer_budget_is_spent(self):
        ledger, *_ = _ledger(answer={"k1": 2})
        self.assertFalse(ledger.answer_open("k1"))
        self.assertTrue(ledger.admit("s06_repeat", "k1", 1).admitted)

    def test_requested_per_call_bound(self):
        ledger, *_ = _ledger()
        for i in range(rl.REQUESTED_PER_CALL):
            self.assertTrue(ledger.admit("s06_repeat", "k%d" % (i // 2), i).admitted)
        self.assertEqual(ledger.admit("s06_repeat", "k9", 99).reason, "requested_call_spent")


class TestRecordOnly(unittest.TestCase):
    def test_recovery_re_says_are_recorded_never_refused_never_counted(self):
        ledger, counters, *_ = _ledger()
        for family in ("s02_fallback", "s14_tail", "s18_yield", "guard_unsettled",
                       "router_overlap_capped", "s15_reinvite", "s16_respeak"):
            for _ in range(5):
                self.assertTrue(ledger.record(family, "k3", 1).admitted)
        for family in ("silence_prompt", "silence_nudge", "silence_goodbye", "qna_nudge"):
            self.assertTrue(ledger.record(family).admitted)
        self.assertEqual(ledger.records, [])
        self.assertEqual(counters, {"answer": {}, "drift": {}, "interrupted": {}, "continuation": {}})
        # Review R1: three recovery re-says on k3, then an unheard overlap:
        # k3 is still asked (today's allowance).
        self.assertTrue(ledger.decide("guard_unheard_continuation", "k3", 2).admitted)
        self.assertTrue(ledger.decide("router_overlap", "k3", 2).admitted)

    def test_record_only_families_cannot_be_decided(self):
        ledger, *_ = _ledger()
        with self.assertRaises(ValueError):
            ledger.decide("s02_fallback", "k1", 1)
        with self.assertRaises(ValueError):
            ledger.record("answer_gate", "k1", 1)


class TestDeliveryRulesEqualToday(unittest.TestCase):
    """Each delivery family is exactly its inherited sub-cap expression."""

    def test_exhaustive_small_states(self):
        cap = 2
        for a in range(3):
            for d in range(3):
                for i in range(2):
                    for c in range(3):
                        seed = dict(answer={"k": a}, drift={"k": d}, interrupted={"k": i}, continuation={"k": c})
                        ledger, *_ = _ledger(cap=cap, **seed)
                        holds = a + d + i
                        legacy = {
                            "interrupted_inherited": i < 1,
                            "drift": d < 2 and holds < 3,
                            "router_overlap": i < 1 and holds < 3,
                            "router_continuation": c < 2,
                            "guard_unheard_continuation": holds + c < 3 and c < 2,
                            "guard_unheard_interrupted": holds + c < 3 and i < 1,
                            "s13_interrupted": i < 1,
                        }
                        for family, expected in legacy.items():
                            with self.subTest(family=family, a=a, d=d, i=i, c=c):
                                self.assertEqual(ledger.decide(family, "k", 1, log=False).admitted, expected)
                        # Answer families: today's expression AND the R2 reservation.
                        with self.subTest(family="answer_gate", a=a, d=d, i=i):
                            self.assertEqual(ledger.decide("answer_gate", "k", 1, log=False).admitted,
                                             a < cap and holds < 3 and holds < 2)
                            self.assertEqual(ledger.answer_open("k"), a < cap and holds < 2)
                        with self.subTest(family="guard_heard", a=a, d=d, i=i):
                            self.assertEqual(ledger.decide("guard_heard", "k", 1, log=False).admitted,
                                             i < 1 and holds < 2)


class TestBoundaryVerdicts(unittest.TestCase):
    def test_matching_verdict_names_the_action(self):
        ledger, *_ = _ledger()
        q = phone.PhonePlanQuestion("k1", "What is your notice period?", True, None)
        boundary = {"question": q, "exchange_id": 4,
                    rl.BOUNDARY_KEY: ledger.stamp(rl.ADVANCE, "k1", 4, "advanced")}
        self.assertEqual(rl.RepairLedger.boundary_action(boundary), rl.ADVANCE)
        boundary[rl.BOUNDARY_KEY] = ledger.stamp(rl.HOLD, "k1", 4, "held")
        self.assertEqual(rl.RepairLedger.boundary_action(boundary), rl.HOLD)

    def test_foreign_verdict_is_ignored(self):
        ledger, *_ = _ledger()
        q = phone.PhonePlanQuestion("k1", "What is your notice period?", True, None)
        for stamp in (ledger.stamp(rl.ADVANCE, "k2", 4, "advanced"),
                      ledger.stamp(rl.ADVANCE, "k1", 5, "advanced"), "advance", None):
            with self.subTest(stamp=stamp):
                self.assertIsNone(rl.RepairLedger.boundary_action(
                    {"question": q, "exchange_id": 4, rl.BOUNDARY_KEY: stamp}))

    def test_verdicts_are_immutable(self):
        ledger, *_ = _ledger()
        verdict = ledger.admit("answer_gate", "k1", 1)
        with self.assertRaises(Exception):
            verdict.admitted = False  # type: ignore[misc]


class TestLogLine(unittest.TestCase):
    def test_fields_are_allowlisted_and_content_free(self):
        import observability
        ledger, _, _, _, log = _ledger()
        ledger.admit("answer_gate", "k1", 1)
        ledger.admit("answer_gate", "k1", 1)
        ledger.admit("s06_repeat", "k1", 2)
        ledger.record("s02_fallback", "k1", 2)
        ledger.admit("answer_gate", "k1", 3)
        ledger.admit("answer_gate", "k1", 4)
        self.assertTrue(log.call_args_list)
        for call in log.call_args_list:
            self.assertEqual(call.args, ("unknown_event",))
            self.assertTrue(set(call.kwargs) <= observability._ALLOWED_META_KEYS, call.kwargs)
            self.assertEqual(call.kwargs["error_type"], rl.LOG_TYPE)
            for field in ("error_category", "rejection_reason", "phase"):
                self.assertRegex(call.kwargs[field], r"^[a-z0-9_]{1,64}$")
            self.assertNotIn("k1", call.kwargs.values())

    def test_reasons_are_a_closed_set(self):
        ledger, _, _, _, log = _ledger(answer={"k9": 2}, interrupted={"k8": 1})
        ledger.admit("answer_gate", "k9", 1)
        ledger.admit("guard_heard", "k8", 1)
        ledger.admit("s13_followup", "k7", 1, action_id="g:1:k7")
        ledger.admit("s06_repeat", None, 1)
        for call in log.call_args_list:
            self.assertIn(call.kwargs["rejection_reason"], rl.REASONS | {"answer_call_would_refuse"})



# ── Part 2: the real native coordinator (S12 virtual clock) ─────────────

import asyncio
import functools

# The suite modules install the SDK stubs before agent is imported.
from tests.test_m036_repeat_presence import _S06Coordinator
from tests.test_phone_gate import _FakeSpeech, _default_state, _make_native_coordinator
import agent as agent_mod
import phone_m036_bundle

_BASE = {name: "off" for name in phone_m036_bundle.CHILD_NAMES}
S20_ON = {**_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
S20_OFF = {**_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "off"}
S20_MASTER_OFF = {**_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "on"}
S20_CHILD_OFF = {**_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "off"}

NONANSWER = "If I answer that, will you tell me the salary band first?"
ANSWERS = (
    "I have worked in operations for six years at a logistics firm.",
    "My notice period is thirty days.",
    "I am based in Pune and can relocate.",
    "I want a larger team and more ownership.",
)
QUESTIONS = (
    ("k1", "Tell me about your recent role."),
    ("k2", "What is your notice period?"),
    ("k3", "Which city are you based in?"),
    ("k4", "Why are you looking for a change?"),
)


class _S20Coordinator(_S06Coordinator):
    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None} for key, text in QUESTIONS
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = QUESTIONS[0][1]
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    async def s20_schedule(self, clock, turns, *, seed=None):
        result = await self.schedule(clock, turns, seed=seed)
        return result

    def snapshot(self, agent, client, hooks):  # type: ignore[override]
        out = super().snapshot(agent, client, hooks)
        out["drift"] = dict(agent._ask_drift_reask_counts)
        out["outcomes"] = [row.get("disposition") for row in client.boundaries]
        log = hooks["log"]
        calls = log.info.call_args_list + log.warn.call_args_list
        out["commit_fences"] = [
            c.kwargs.get("error_category") for c in calls
            if c.kwargs.get("error_type") == "phone_toolless_commit"
        ]
        out["gate"] = [
            c.kwargs.get("error_category") for c in calls
            if c.kwargs.get("error_type") == "phone_answer_gate"
        ]
        out["ledger"] = [
            (c.kwargs.get("error_category"), c.kwargs.get("rejection_reason"), c.kwargs.get("phase"))
            for c in calls if c.kwargs.get("error_type") == rl.LOG_TYPE
        ]
        return out

    def run_s20(self, turns, **kwargs):
        async def scenario(clock):
            return await self.s20_schedule(clock, turns, **kwargs)
        baseline = self.run_virtual(scenario, S20_OFF)
        self.assertEqual(baseline["ledger"], [], "OFF: the ledger never logs")
        for profile in (S20_MASTER_OFF, S20_CHILD_OFF):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, S20_ON)


class TestCoordinatorInstall(_S20Coordinator):
    def test_ledger_installed_only_when_effective(self):
        async def scenario(clock):
            agent, *_rest, hooks = await self.coordinator()
            try:
                return agent._m036_repair_ledger
            finally:
                await self.close(hooks)
        for profile in (S20_OFF, S20_MASTER_OFF, S20_CHILD_OFF):
            with self.subTest(profile=profile):
                self.assertIsNone(self.run_virtual(scenario, profile))
        self.assertIsInstance(self.run_virtual(scenario, S20_ON), rl.RepairLedger)


class TestAnswerGateRouting(_S20Coordinator):
    def test_answer_only_flow_equals_today(self):
        off, on = self.run_s20([NONANSWER, NONANSWER, NONANSWER])
        for result in (off, on):
            self.assertEqual(result["answer_reasks"], {"k1": 2})
            self.assertEqual(result["keys"], ["k1"])
            self.assertEqual(result["gate"], ["nonanswer_reask", "nonanswer_reask",
                                              "reask_cap_reached_advancing"])
        self.assertEqual(on["outcomes"], off["outcomes"])
        self.assertIn(("answer_admitted", "admitted", "answer_gate"), on["ledger"])
        self.assertIn(("answer_refused", "answer_key_spent", "answer_gate"), on["ledger"])

    def test_delivery_first_keeps_the_last_slot_and_the_commit_lands(self):
        # Review R2 + the Astra mismatch: after one delivery re-ask the gate
        # refuses the second answer re-ask (the slot is kept for delivery) and
        # authors the next question; the commit fence must consume the hook's
        # verdict (the legacy count expression still says "under cap").
        seed = {"_interrupted_reask_counts": {"k1": 1}}
        off, on = self.run_s20([NONANSWER, NONANSWER], seed=seed)
        self.assertEqual(off["answer_reasks"], {"k1": 2})
        self.assertEqual(off["keys"], [])
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertEqual(on["keys"], ["k1"], "exactly one commit; the cursor advanced")
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        self.assertNotIn("nonanswer_commit_skipped", on["commit_fences"])
        self.assertIn(("answer_refused", "answer_reserved_for_delivery", "answer_gate"), on["ledger"])
        self.assertEqual(on["objective"], QUESTIONS[1][1])

    def test_per_call_ceiling_is_logged_not_enforced_on_the_inherited_gate(self):
        turns = []
        for answer in ANSWERS[:3]:
            turns += [NONANSWER, answer]
        turns += [NONANSWER]
        off, on = self.run_s20(turns)
        self.assertEqual(on["answer_reasks"], off["answer_reasks"])
        self.assertEqual(on["answer_reasks"], {"k1": 1, "k2": 1, "k3": 1, "k4": 1})
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["keys"], ["k1", "k2", "k3"])
        reasons = [reason for _c, reason, _f in on["ledger"]]
        self.assertIn("answer_call_would_refuse", reasons)


if __name__ == "__main__":
    unittest.main()
