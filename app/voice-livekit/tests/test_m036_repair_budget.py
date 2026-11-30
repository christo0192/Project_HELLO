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
        # Two answer records on k1 (and one on k2, so three in the call): an
        # unheard k1 ask keeps today's delivery allowance.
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
    def test_same_exchange_same_family_spends_once(self):
        ledger, counters, *_ = _ledger()
        first = ledger.admit("answer_gate_coalesced", "k1", 7)
        second = ledger.admit("answer_gate_coalesced", "k1", 7)
        self.assertTrue(first.admitted and not first.coalesced)
        self.assertTrue(second.admitted and second.coalesced)
        self.assertEqual(counters["answer"], {"k1": 1})
        self.assertEqual(len(ledger.records), 1)

    def test_another_family_in_the_same_exchange_spends_its_own_allowance(self):
        # Review R5: only the same mechanism's re-authoring coalesces. The S01
        # guard's interrupted ask after its continuation allowance (same
        # exchange, S04-superseded) spends the interrupted re-ask, as today.
        ledger, counters, *_ = _ledger(continuation={"k2": 1})
        ledger.admit("guard_unheard_continuation", "k2", 4)
        self.assertEqual(ledger.decide("guard_unheard_continuation", "k2", 4).reason, "coalesced")
        v = ledger.admit("guard_unheard_interrupted", "k2", 4)
        self.assertTrue(v.admitted and not v.coalesced)
        self.assertEqual(counters["interrupted"], {"k2": 1})
        self.assertFalse(ledger.admit("answer_gate", "k1", 7).coalesced)
        self.assertFalse(ledger.admit("answer_gate_coalesced", "k1", 7).coalesced)

    def test_coalesced_is_admitted_even_after_the_cap_is_spent(self):
        ledger, counters, *_ = _ledger()
        ledger.admit("answer_gate", "k1", 1)
        ledger.admit("answer_gate", "k1", 2)
        # A split fragment of exchange 2 re-authors the same re-ask.
        self.assertTrue(ledger.admit("answer_gate", "k1", 2).coalesced)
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
        self.assertEqual(counters["answer"], {"k1": 1}, "one debit per logical exchange, as today")

    def test_s13_cut_reask_coalesces_with_the_inherited_interrupted_reask(self):
        # Finalizer N4: a same-exchange FIX3 re-entry is coalesced; the S13
        # cut re-ask it routes to must not write the interrupted count again.
        ledger, counters, *_ = _ledger()
        ledger.write_unchecked("s13_interrupted", "k2", 6)
        again = ledger.decide("interrupted_inherited", "k2", 6)
        self.assertTrue(again.admitted and again.coalesced)
        self.assertTrue(ledger.write_unchecked("s13_interrupted", "k2", 6).coalesced)
        self.assertEqual(counters["interrupted"], {"k2": 1})


class TestRequestedEqualsToday(unittest.TestCase):
    """Finalizer M1/M3: a candidate's request keeps today's S06 accounting
    exactly (risk plan: combined per-key ceiling 3; requests keep "their
    existing separate reasons and limits"). No per-call bound exists."""

    def test_requests_debit_the_answer_budget_as_today(self):
        ledger, counters, repeats, *_ = _ledger()
        ledger.admit("s06_repeat", "k1", 1)
        ledger.admit("s06_repeat", "k1", 2)
        self.assertEqual(counters["answer"], {"k1": 2})
        self.assertEqual(repeats, {1, 2})
        self.assertFalse(ledger.answer_open("k1"))
        self.assertEqual(ledger.admit("s06_repeat", "k1", 3).reason, "answer_key_spent")

    def test_no_per_call_bound_on_requests(self):
        # The review's M1 schedule: one request on each of many questions.
        ledger, *_ = _ledger()
        for i in range(12):
            with self.subTest(i=i):
                self.assertTrue(ledger.admit("s06_repeat", "k%d" % i, i).admitted)
                self.assertTrue(ledger.decide("s06_late_repeat", "k%d" % i, 100 + i).admitted)
        self.assertFalse(hasattr(rl, "REQUESTED_PER_CALL"))

    def test_exhaustive_small_states_equal_the_inherited_expression(self):
        cap = 2
        for a in range(4):
            for d in range(3):
                for i in range(2):
                    ledger, *_ = _ledger(cap=cap, answer={"k": a}, drift={"k": d}, interrupted={"k": i})
                    expected = a < cap and a + d + i < 3
                    for family in ("s06_repeat", "s06_late_repeat"):
                        with self.subTest(family=family, a=a, d=d, i=i):
                            self.assertEqual(ledger.decide(family, "k", 1, log=False).admitted, expected)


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
                        # Finalizer M2: the heard-cut re-ask keeps today's rule
                        # exactly (no reserved slot).
                        with self.subTest(family="guard_heard", a=a, d=d, i=i):
                            self.assertEqual(ledger.decide("guard_heard", "k", 1, log=False).admitted,
                                             i < 1 and holds < 3)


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



# â”€â”€ Part 2: the real native coordinator (S12 virtual clock) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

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

    async def s20_schedule(self, clock, turns, **kwargs):
        return await self.schedule(clock, turns, **kwargs)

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



from tests import test_m036_essential_repair as s07
from tests import test_m036_interrupted_credit as ic
from tests.test_m036_timing_bank import _VirtualCoordinatorTest

S06 = "PHONE_REPEAT_PRESENCE_REPAIR"
SPLIT_FIRST = "I have been working in operations for a while now"
REPEAT = "Repeat the question again"
SPLIT_SECOND = "and the next steps for this role, what does that involve?"


class _S20WithChildren(_S20Coordinator):
    """Arms with other children ON: before (S20 off) and after (S20 on);
    master OFF with everything ON must equal everything OFF."""
    CHILDREN: tuple[str, ...] = ()

    def arms(self):
        extra = {name: "on" for name in self.CHILDREN}
        return (
            {**_BASE, "PHONE_M036_BUNDLE": "off"},
            {**_BASE, **extra, "PHONE_M036_BUNDLE": "off", FLAG: "on"},
            {**_BASE, **extra, "PHONE_M036_BUNDLE": "on", FLAG: "off"},
            {**_BASE, **extra, "PHONE_M036_BUNDLE": "on", FLAG: "on"},
        )

    def run_s20(self, turns, **kwargs):
        async def scenario(clock):
            return await self.s20_schedule(clock, turns, **kwargs)
        off, master_off, before, on = self.arms()
        baseline = self.run_virtual(scenario, off)
        self.assertEqual(self.run_virtual(scenario, master_off), baseline)
        before_result = self.run_virtual(scenario, before)
        self.assertEqual(before_result["ledger"], [])
        return before_result, self.run_virtual(scenario, on)


class TestCoalescedGateVerdict(_S20Coordinator):
    def test_last_allowed_coalesced_reask_holds_the_in_flight_commit(self):
        # The coalesced gate admits its LAST allowed re-ask; the in-flight
        # commit must consume the hold instead of re-reading the (now spent)
        # counter and committing under the re-ask being spoken.
        seed = {"_answer_reask_counts": {"k1": 1}}
        off, on = self.run_s20([SPLIT_FIRST], seed=seed, fragment=(0, SPLIT_SECOND))
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertIn("coalesced_nonanswer_reask", on["gate"])
        self.assertIn("repair_hold_commit_skipped", on["commit_fences"])
        self.assertEqual(on["keys"], [], "the held key is never committed under its re-ask")
        # Today's defect, kept for the OFF arm: the spent counter lets it commit.
        self.assertEqual(off["keys"], ["k1"])

    def test_first_coalesced_reask_matches_today(self):
        off, on = self.run_s20([SPLIT_FIRST], fragment=(0, SPLIT_SECOND))
        for result in (off, on):
            self.assertEqual(result["answer_reasks"], {"k1": 1})
            self.assertEqual(result["keys"], [])
            self.assertIn("coalesced_nonanswer_reask", result["gate"])


class TestCommitFenceVerdicts(_S20Coordinator):
    def _boundary(self, agent, state, text, *, verdict=None, evidence=False):
        boundary = {
            "question": state.question_at(0), "prompt": state.question_at(0).spoken_text,
            "candidate": text, "expected_index": 0, "ask_delivered": True,
            "source_event_id": phone.plan_source_event_id("k1"),
            "exchange_id": 5, "input_revision": 1, "revision": 1,
            "answer_disposition": phone.PHONE_ANSWER_ANSWERED, "answer_evidence": evidence,
            "topic_relation": "related", "covered_following_keys": [],
        }
        if verdict is not None:
            boundary[rl.BOUNDARY_KEY] = agent._m036_repair_ledger.stamp(verdict, "k1", 5, "advanced")
        return boundary

    def _commit(self, profile, text, verdict, *, evidence=False):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                use = verdict if agent._m036_repair_ledger is not None else None
                await agent._commit_after_reply(
                    self._boundary(agent, state, text, verdict=use, evidence=evidence))
                await asyncio.sleep(.2)
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        return self.run_virtual(scenario, profile)

    def test_advanced_filler_boundary_commits_unanswered(self):
        # Review R4 schedule 2: a filler the hook advanced past (it authored
        # the next question) is committed once, honestly unanswered.
        off = self._commit(S20_OFF, "Umm", rl.ADVANCE)
        self.assertEqual(off["keys"], [])
        self.assertIn("non_substantive_commit_skipped", off["commit_fences"])
        on = self._commit(S20_ON, "Umm", rl.ADVANCE)
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        self.assertIn("non_substantive_committed_unanswered", on["commit_fences"])

    def test_advanced_nonanswer_boundary_commits_unanswered(self):
        # Review R4 schedule 1: merged words read as a non-answer after the
        # hook advanced; the counters are still under cap.
        off = self._commit(S20_OFF, NONANSWER, rl.ADVANCE)
        self.assertEqual(off["keys"], [])
        on = self._commit(S20_ON, NONANSWER, rl.ADVANCE)
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_unanswered"])

    def test_advanced_boundary_with_answer_evidence_keeps_the_hooks_fields(self):
        # Finalizer N1: only an evidence-free boundary is downgraded; one the
        # hook recorded WITH answer evidence commits with the hook's fields.
        for text in ("Umm", NONANSWER):
            with self.subTest(text=text):
                on = self._commit(S20_ON, text, rl.ADVANCE, evidence=True)
                self.assertEqual(on["keys"], ["k1"])
                self.assertEqual(on["outcomes"], ["asked_answered"])
                self.assertEqual(on["commit_fences"].count("non_substantive_committed_unanswered")
                                 + on["commit_fences"].count("nonanswer_committed_unanswered"), 0)

    def test_one_log_line_per_downgraded_boundary(self):
        on = self._commit(S20_ON, "Umm", rl.ADVANCE)
        self.assertEqual(on["commit_fences"].count("non_substantive_committed_unanswered"), 1)
        self.assertNotIn("nonanswer_committed_unanswered", on["commit_fences"])

    def test_hold_verdict_is_skipped_and_no_verdict_uses_the_one_predicate(self):
        on = self._commit(S20_ON, ANSWERS[0], rl.HOLD)
        self.assertEqual(on["keys"], [])
        self.assertIn("repair_hold_commit_skipped", on["commit_fences"])
        # No verdict (a seeded boundary): the hook's own answer predicate.
        on = self._commit(S20_ON, NONANSWER, None)
        self.assertEqual(on["keys"], [])
        self.assertIn("nonanswer_commit_skipped", on["commit_fences"])
        on = self._commit(S20_ON, ANSWERS[0], None)
        self.assertEqual(on["keys"], ["k1"])


class TestHoldStampedWhileWaitingForTheLock(_S20Coordinator):
    """Review int4c N3: the hook's HOLD can be stamped on a boundary AFTER its
    commit read the verdict and while it waits for commit_lock (another
    commit's slow RPC holds it). The verdict is read again inside the lock, so
    the held key is never committed under the re-ask being spoken."""

    K1_RPC_SEC = 5.0

    @staticmethod
    def _boundary(state, index, text, exchange):
        question = state.question_at(index)
        return {
            "question": question, "prompt": question.spoken_text, "candidate": text,
            "expected_index": index, "ask_delivered": True,
            "source_event_id": phone.plan_source_event_id(question.key),
            "exchange_id": exchange, "input_revision": 1, "revision": 1,
            "answer_disposition": phone.PHONE_ANSWER_ANSWERED, "answer_evidence": True,
            "topic_relation": "related", "covered_following_keys": [],
        }

    def _run(self, profile, *, stamp):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            original = client.commit_boundary
            calls = []

            async def slow(*args, **kwargs):
                key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                calls.append(key)
                if key == "k1":
                    await asyncio.sleep(self.K1_RPC_SEC)
                return await original(*args, **kwargs)

            client.commit_boundary = slow
            try:
                hooks["assistant_delivery_complete"].set()
                first = asyncio.ensure_future(
                    agent._commit_after_reply(self._boundary(state, 0, ANSWERS[0], 5)))
                await asyncio.sleep(.5)
                self.assertEqual(calls, ["k1"], "k1's RPC holds commit_lock")
                held = self._boundary(state, 1, ANSWERS[1], 6)
                ledger = agent._m036_repair_ledger
                if ledger is not None:
                    held[rl.BOUNDARY_KEY] = ledger.stamp(rl.ADVANCE, "k2", 6, "advanced")
                second = asyncio.ensure_future(agent._commit_after_reply(held))
                await asyncio.sleep(2.0)
                self.assertFalse(second.done(), "k2's commit waits for the lock")
                if stamp and ledger is not None:
                    # The coalesced gate's re-ask stamps the in-flight dict.
                    held[rl.BOUNDARY_KEY] = ledger.stamp(rl.HOLD, "k2", 6, "held")
                await asyncio.gather(first, second)
                await asyncio.sleep(.2)
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        return self.run_virtual(scenario, profile)

    def test_a_hold_stamped_while_waiting_is_honoured_inside_the_lock(self):
        on = self._run(S20_ON, stamp=True)
        self.assertEqual(on["keys"], ["k1"], "the held key is never committed under its re-ask")
        self.assertEqual(on["commit_fences"].count("repair_hold_commit_skipped"), 1)

    def test_without_a_late_hold_both_commits_land(self):
        for profile in (S20_ON, S20_OFF):
            with self.subTest(profile=profile[FLAG]):
                result = self._run(profile, stamp=False)
                self.assertEqual(result["keys"], ["k1", "k2"])
                self.assertNotIn("repair_hold_commit_skipped", result["commit_fences"])

    def test_s20_off_is_unchanged(self):
        # No ledger: nothing is stamped, both commits land as today.
        off = self._run(S20_OFF, stamp=True)
        self.assertEqual(off["keys"], ["k1", "k2"])


def _without_ledger(result):
    """The trace minus S20's own log lines (the only allowed S20-on delta)."""
    return {k: v for k, v in result.items() if k != "ledger"}


class TestRequestedCoordinator(_S20WithChildren):
    """Finalizer M1/M3: S06 requests behave exactly as today with S20 on."""
    CHILDREN = (S06,)

    def test_a_request_spends_the_answer_budget_as_today(self):
        before, on = self.run_s20([REPEAT, NONANSWER, NONANSWER])
        self.assertEqual(before["gate"], ["nonanswer_reask", "reask_cap_reached_advancing"])
        self.assertEqual(before["keys"], ["k1"])
        self.assertEqual(_without_ledger(on), _without_ledger(before))
        self.assertIn(("requested_admitted", "admitted", "s06_repeat"), on["ledger"])

    def test_a_spent_request_takes_the_inherited_bounded_advance(self):
        # The third explicit repeat request on one key takes the inherited
        # path exactly as today: a spoken bounded advance, recorded
        # unanswered (never silence, never an answer).
        before, on = self.run_s20([REPEAT] * 3)
        self.assertEqual(_without_ledger(on), _without_ledger(before))
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        self.assertTrue(on["trace"][2]["instructions"])
        self.assertEqual(on["categories"], ["repeat_hold", "repeat_hold", "repeat_exhausted"])
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertIn(("requested_refused", "answer_key_spent", "s06_repeat"), on["ledger"])


SEVEN = tuple(
    [("k1", "Tell me about your recent role."), ("k2", "What is your notice period?"),
     ("k3", "Which city are you based in?")]
    + [("k%d" % i, "Question number %d about your background?" % i) for i in range(4, 8)]
)


class TestRequestsAcrossTheCall(_S20WithChildren):
    """Review M1: one request on each of six questions (a bad line). Today
    every request is served; S20 on must equal S20 off (no per-call bound)."""
    CHILDREN = (S06,)

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None} for key, text in SEVEN
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = SEVEN[0][1]
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def _six(self, request):
        turns = []
        for i in range(6):
            turns += [request, "My honest answer for question %d is that I have five years of it." % (i + 1)]
        return turns

    def test_six_repeat_requests_are_all_served(self):
        before, on = self.run_s20(self._six(REPEAT))
        self.assertEqual(before["categories"].count("repeat_hold"), 6)
        self.assertEqual(before["keys"], ["k1", "k2", "k3", "k4", "k5", "k6"])
        self.assertEqual(_without_ledger(on), _without_ledger(before))
        self.assertFalse([x for x in on["ledger"] if x[0].endswith("refused")])

    def test_six_presence_checks_are_all_served(self):
        before, on = self.run_s20(self._six("Hello?"))
        self.assertEqual(_without_ledger(on), _without_ledger(before))
        self.assertNotIn("nonanswer_reask", on["gate"])


class TestHeardCutKeepsTodaysRule(_VirtualCoordinatorTest):
    """Review M2: k2 already had its answer re-asks (or one answer and one
    drift re-ask); the candidate then cuts the heard k2 line with unrelated
    words. Today (S01 on): one heard re-ask under the ceiling of three. S20
    on must give exactly the same call."""
    schedule = ic.TestCoordinatorMatrix.schedule
    SEEDS = (
        {"_answer_reask_counts": {"k2": 2}},
        {"_answer_reask_counts": {"k2": 1}, "_ask_drift_reask_counts": {"k2": 1}},
    )
    seed: dict = {}

    async def coordinator(self, **kwargs):
        result = await ic.TestCoordinatorMatrix.coordinator(self, **kwargs)
        for attr, values in self.seed.items():
            getattr(result[0], attr).update(values)
        return result

    def test_heard_cut_reask_equal_with_and_without_s20(self):
        scenario = lambda clock: self.schedule(clock, cut="question", answer=s07.UNRELATED)  # noqa: E731
        for seed in self.SEEDS:
            with self.subTest(seed=seed):
                self.seed = seed
                before = self.run_virtual(scenario, ic.ON)
                self.assertEqual(before["interrupt_reasks"], {"k2": 1}, "today: one heard re-ask")
                after = self.run_virtual(scenario, {**ic.ON, FLAG: "on"})
                self.assertEqual(after, before)


class TestS07Equivalence(s07._S07Coordinator):
    """S07 flows that never meet the reservation are unchanged by S20."""

    def test_s07_schedules_equal_with_and_without_s20(self):
        schedules = (
            [s07.UNRELATED, "Thirty days."],
            [s07.GARBLE, s07.GARBLE, "Thirty days."],
            [s07.UNRELATED, s07.UNRELATED, s07.UNRELATED, "Thirty days."],
        )
        for turns in schedules:
            with self.subTest(turns=turns):
                scenario = lambda clock, turns=turns: self.run_turns(clock, turns)  # noqa: E731
                before = self.run_virtual(scenario, s07.ON)
                after = self.run_virtual(scenario, {**s07.ON, FLAG: "on"})
                self.assertEqual(self._comparable(after), self._comparable(before))


class TestS01Equivalence(_VirtualCoordinatorTest):
    """Delivery flows keep today's sub-caps and ceiling: every S01 matrix
    schedule (credit guard ON) is identical with S20 ON."""
    schedule = ic.TestCoordinatorMatrix.schedule

    def test_s01_matrix_equal_with_and_without_s20(self):
        cases = (
            dict(), dict(router=False), dict(cut="nothing", committed=False), dict(cut="unknown"),
            dict(target=False), dict(target=False, cap=True), dict(cancelled=True),
            dict(cut="question", answer="My notice period is thirty days."),
            dict(cut="question", answer=s07.UNRELATED), dict(cap=True), dict(continued=2),
            dict(cut="question", delivered=True, answer=s07.UNRELATED), dict(delivery_caps=True),
            dict(cut="question", delivery_caps=True, answer=s07.UNRELATED),
            dict(slow_origin=True), dict(then_answer="Thirty days."),
            dict(continuation_during_reask=True), dict(split="and also payroll."),
        )
        for kwargs in cases:
            with self.subTest(**kwargs):
                scenario = lambda clock, kwargs=kwargs: self.schedule(clock, **kwargs)  # noqa: E731
                before = self.run_virtual(scenario, ic.ON)
                after = self.run_virtual(scenario, {**ic.ON, FLAG: "on"})
                self.assertEqual(after, before)



class TestSingleWriterPin(unittest.TestCase):
    """While the ledger is installed it is the ONLY writer: every inherited
    counter write in the coordinator sits in the OFF branch of a ledger
    (or ledger-verdict) test."""

    WATCHED = {"answer_reask_counts", "ask_drift_reask_counts", "interrupted_reask_counts",
               "continuation_counts", "reask_counter"}
    VERDICTS = ("request", "overlap", "s07", "s13", "guard", "merged", "fix3", "drift", "gate")
    GUARD = __import__("re").compile(
        r"\b(?:repair_ledger|(?:%s)_verdict) is not None\b" % "|".join(VERDICTS)
    )

    def test_guard_names_are_exactly_the_ledger_verdicts(self):
        # Every `<name>_verdict` local in the coordinator is assigned from a
        # ledger call or None, so `is not None` implies the ledger is ON.
        source, fn, _ = self._coordinator()
        assigned = {}
        for node in ast.walk(fn):
            if isinstance(node, ast.Assign) and len(node.targets) == 1 \
                    and isinstance(node.targets[0], ast.Name) and node.targets[0].id.endswith("_verdict"):
                assigned.setdefault(node.targets[0].id, []).append(ast.get_source_segment(source, node.value) or "")
        for name in self.VERDICTS:
            values = assigned.get(name + "_verdict")
            with self.subTest(verdict=name):
                self.assertTrue(values, "no assignment of %s_verdict" % name)
                for value in values:
                    self.assertTrue(
                        value.strip() == "None" or "repair_ledger" in value
                        or value.startswith("_m036_guard_repair_verdict("), value)
        self.assertFalse(self.GUARD.search("foo_verdict is not None"))
        self.assertTrue(self.GUARD.search("repair_ledger is not None"))

    def _coordinator(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        fn = next(node for node in tree.body if isinstance(node, ast.AsyncFunctionDef)
                  and node.name == "_run_native_phone_screening")
        parents = {}
        for node in ast.walk(fn):
            for child in ast.iter_child_nodes(node):
                parents[child] = node
        return source, fn, parents

    def _writes(self, fn):
        for node in ast.walk(fn):
            if isinstance(node, (ast.Assign, ast.AugAssign)):
                targets = node.targets if isinstance(node, ast.Assign) else [node.target]
                for target in targets:
                    if (isinstance(target, ast.Subscript) and isinstance(target.value, ast.Name)
                            and target.value.id in self.WATCHED):
                        yield node, target.value.id
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
                owner = node.func.value
                if isinstance(owner, ast.Name) and (
                    (owner.id == "repeat_counted_exchanges" and node.func.attr == "add")
                    or (owner.id == "spontaneous_probe_ledger" and node.func.attr == "reserve")
                ):
                    yield node, owner.id + "." + node.func.attr

    def test_every_inherited_write_is_in_a_ledger_off_branch(self):
        source, fn, parents = self._coordinator()
        writes = list(self._writes(fn))
        self.assertGreaterEqual(len(writes), 18, "the write inventory shrank: re-check the pin")
        for node, name in writes:
            guarded = False
            child, parent = node, parents.get(node)
            while parent is not None:
                if isinstance(parent, ast.If) and any(child is n or self._contains(n, child) for n in parent.orelse):
                    test = ast.get_source_segment(source, parent.test) or ""
                    # Finalizer N6: only the ledger itself or a NAMED ledger
                    # verdict (set only when the ledger is installed) guards.
                    if self.GUARD.search(test):
                        guarded = True
                        break
                child, parent = parent, parents.get(parent)
            with self.subTest(write=name, line=node.lineno):
                self.assertTrue(guarded, "unrouted counter write at agent.py:%d" % node.lineno)

    @staticmethod
    def _contains(tree, node):
        return any(n is node for n in ast.walk(tree))

    def test_the_ledger_never_waits_inside_the_coordinator(self):
        # Every ledger call is a plain synchronous call (never awaited).
        source, fn, _ = self._coordinator()
        for node in ast.walk(fn):
            if isinstance(node, ast.Await):
                text = ast.get_source_segment(source, node) or ""
                self.assertNotIn("repair_ledger", text)



class TestAddedLatency(_S20WithChildren):
    """Zero added delay: on the S12 virtual clock every hook return and every
    commit lands at the same millisecond with S20 ON (any added wait, sleep
    or timeout would move the virtual clock)."""
    CHILDREN = (S06, "PHONE_ESSENTIAL_ANSWER_REPAIR", "PHONE_INTERRUPTED_CREDIT_GUARD",
                "PHONE_WATCHDOG_SPEECH_PAUSE")

    async def timeline(self, clock, turns):
        agent, session, state, client, hooks = await self.coordinator()
        commits = []
        original = client.commit_boundary

        async def timed(*args, **kwargs):
            outcome = await original(*args, **kwargs)
            commits.append(clock.now_ms)
            return outcome
        client.commit_boundary = timed
        try:
            hooks["assistant_delivery_complete"].set()
            returns = []
            for text in turns:
                await self.turn(hooks, text)
                returns.append(clock.now_ms)
                await asyncio.sleep(.05)
                self.deliver(hooks, agent._endpointing_reply_snapshot.get("fallback") or "")
            await asyncio.sleep(.8)
            return {"returns": returns, "commits": commits, "keys": list(client.committed_keys)}
        finally:
            await self.close(hooks)

    def test_hook_and_commit_times_are_identical(self):
        schedules = (
            [NONANSWER, NONANSWER, NONANSWER, ANSWERS[1]],
            [ANSWERS[0], ANSWERS[1], ANSWERS[2], ANSWERS[3]],
            [REPEAT, ANSWERS[0], NONANSWER, ANSWERS[1]],
        )
        _, _, before_arm, on_arm = self.arms()
        for turns in schedules:
            with self.subTest(turns=turns):
                scenario = lambda clock, turns=turns: self.timeline(clock, turns)  # noqa: E731
                before = self.run_virtual(scenario, before_arm)
                after = self.run_virtual(scenario, on_arm)
                self.assertEqual(after, before)
                self.assertTrue(before["commits"])


class TestLedgerCost(unittest.TestCase):
    def test_a_decision_costs_microseconds(self):
        import time
        ledger, *_ = _ledger()
        start = time.perf_counter()
        for i in range(2000):
            ledger.admit("answer_gate", "k%d" % (i % 50), i)
            ledger.decide("router_overlap", "k%d" % (i % 50), i, log=False)
        per_call_us = (time.perf_counter() - start) / 4000 * 1e6
        self.assertLess(per_call_us, 500.0)


if __name__ == "__main__":
    unittest.main()
