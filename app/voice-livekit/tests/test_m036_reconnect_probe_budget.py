"""M036 lane L: S07/S13 bot-initiated probes on a restored or resumed leg.

The shared probe ledger (one probe per key, three per leg, essential two)
and the probe clock live in memory for ONE leg. S16 records the
flag-independent fact `resumed_leg` (this leg's gate applied
`consent.resumed`); a coordinator may also start on restored progress
(cursor / completed keys).

Owner decision (2026-11-29): keep S07 essential repairs and S13 follow-ups
ON after a reconnect with a FRESH allowance for that leg, inside the
unchanged per-leg caps and S20's per-leg ledger; the 7-minute window counts
from this leg's answer; the caps count per call-back (no stored record).
The rollback value PHONE_RECONNECT_PROBES=none (also off / false / 0) keeps
the earlier fail-closed rule: no NEW probe on such a leg
(`essential_budget_unknown` / `general_budget_unknown`).

Why a fresh allowance is safe: the cursor only moves on a server-confirmed
commit, so every key before the restored cursor is completed (never the
current key again) and every key after it was never current on any leg.
Only the ENTRY key (owed at the restored cursor) may have been probed
before the drop; that case logs `*_reconnect_entry_key` (content-free).
Synthetic, no providers.
"""
from __future__ import annotations

import asyncio
import contextlib
import functools
import json
import os
from pathlib import Path
import re
import sys
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from tests import test_m036_essential_repair as s07
from tests import test_m036_general_followups as s13
from tests import test_m036_followup_wording_flow as wording_flow
from tests import test_phone_gate as fixtures
from tests import test_phone_overlap_merge as overlap_tests
from tests.test_phone_gate import _default_state, _make_native_coordinator
import agent as agent_mod
import phone
import phone_m036_bundle

POLICY = "PHONE_RECONNECT_PROBES"
RECONNECT = "PHONE_NATURAL_RECONNECT"
RESUMED_EVENTS = ["call.answered", phone.CONSENT_RESUMED_EVENT]
#: Every spelling of the rollback value, and values that keep the default.
ROLLBACK_VALUES = ("none", " NONE ", "off", "False", "0")
DEFAULT_VALUES = (None, "fresh", " Fresh ")
ALL_ON = {**{name: "on" for name in phone_m036_bundle.CHILD_NAMES}, "PHONE_M036_BUNDLE": "on",
          "PHONE_CANDIDATE_QNA_HOLD": "off"}  # M061 S28: the hold has its own tests; this suite pins today's behaviour
_REPO = Path(__file__).resolve().parents[3]
_WORKER = Path(__file__).resolve().parents[1]


@contextlib.contextmanager
def _policy(value):
    """PHONE_RECONNECT_PROBES set to `value` (None = unset) for the block."""
    with patch.dict(os.environ):
        if value is None:
            os.environ.pop(POLICY, None)
        else:
            os.environ[POLICY] = value
        yield


def _resumed_start(**extra):
    real = agent_mod._run_native_phone_screening

    def start(*args, **kwargs):
        kwargs["result"] = phone.PhoneGateResult(
            phone.CLASSIFY_HUMAN, assessment_allowed=True, events=list(RESUMED_EVENTS),
        )
        return real(*args, latency_state={}, **{**extra, **kwargs})
    return start


def _logged(hooks, error_type):
    return [
        call.kwargs.get("error_category")
        for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
        if call.kwargs.get("error_type") == error_type
    ]


class _ResumedLeg:
    """Mixin: the coordinator runs on a leg whose gate applied consent.resumed
    (RESUMED False: an ordinary leg), under POLICY_VALUE (None = unset)."""

    POLICY_VALUE: str | None = None
    RESUMED = True
    STATE_EXTRA: dict = {}

    def run_virtual(self, scenario, profile=None):
        # The resumed fact is flag-independent; keep S16's own seam off so the
        # pre-loop speaks the baseline role line in every arm.
        with _policy(self.POLICY_VALUE):
            return super().run_virtual(scenario, {**(profile or {}), RECONNECT: "off"})

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None}
            for key, text in self.QUESTIONS
        ], **self.STATE_EXTRA)
        start = (
            _resumed_start(**self.COORDINATOR_EXTRA) if self.RESUMED
            else functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                   **self.COORDINATOR_EXTRA)
        )
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        seam = getattr(agent, "_m036_reconnect_seam", None)
        self.assertIsNotNone(seam, "S16 seam recorded on the agent")
        self.assertEqual(seam["resumed_leg"], self.RESUMED, "resumed fact set with S16 off")
        self.assertFalse(seam["leg"], "S16's own continuity seam stays unarmed")
        owed = state.question_at(state.cursor)
        hooks["latest_assistant"][0] = owed.spoken_text if owed is not None else "Thank you."
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result


# ── Step 1: the rollback value and its declarations ───────────────────────


class TestReconnectProbePolicy(unittest.TestCase):
    def test_reader(self):
        for raw, expected in (
            (None, ("fresh", True)), ("fresh", ("fresh", True)), (" FRESH ", ("fresh", True)),
            ("none", ("none", True)), (" NONE ", ("none", True)), ("off", ("none", True)),
            ("false", ("none", True)), ("0", ("none", True)),
            # A mistyped value keeps the owner's default but is flagged so the
            # coordinator can warn (only where the value is consulted).
            ("nnone", ("fresh", False)), ("", ("fresh", False)), ("   ", ("fresh", False)),
            ("on", ("fresh", False)),
        ):
            with self.subTest(raw=raw), _policy(raw):
                self.assertEqual(phone.phone_reconnect_probe_policy(), expected)

    def test_read_literally_once_per_coordinator_and_only_for_s07_or_s13(self):
        source = (_WORKER / "phone.py").read_text(encoding="utf-8")
        self.assertEqual(source.count('os.getenv("PHONE_RECONNECT_PROBES")'), 1)
        agent_source = (_WORKER / "agent.py").read_text(encoding="utf-8")
        self.assertEqual(agent_source.count("phone.phone_reconnect_probe_policy()"), 1)
        self.assertNotIn('os.getenv("PHONE_RECONNECT_PROBES"', agent_source,
                         "agent reads it only through phone.py")
        self.assertNotIn('environ.get("PHONE_RECONNECT_PROBES"', agent_source)
        self.assertIsNotNone(re.search(
            r"phone\.phone_reconnect_probe_policy\(\)\s*\n\s*if essential_answer_repair "
            r"or general_followups else None", agent_source))
        self.assertEqual(agent_source.count("_probe_budget_unknown"), 0, "old helper removed")
        self.assertEqual(agent_source.count("_probe_refused_on_restored_leg():"), 5,
                         "S07 single, S07 coalesced, S13, S24 and S26 (both require S13, so the "
                         "policy is always read when S24 or S26 is effective)")

    def test_declared_like_the_speech_yield_values(self):
        schema = json.loads((_REPO / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][POLICY],
                         {"requiredInProduction": False, "secret": False})
        example = (_WORKER / ".env.example").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r"^PHONE_RECONNECT_PROBES=.*$", example, re.M),
                         ["PHONE_RECONNECT_PROBES=fresh"])
        manifest = (_WORKER / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertEqual(re.findall(r'^\s*PHONE_RECONNECT_PROBES\s*=.*$', manifest, re.M),
                         ['  PHONE_RECONNECT_PROBES = "fresh"'])
        self.assertNotIn(POLICY, (_WORKER / "fly.toml").read_text(encoding="utf-8"),
                         "the browser worker never names it")
        self.assertIn((POLICY, "fresh"), phone_m036_bundle.CONFIG_DEFAULTS)
        self.assertNotIn(POLICY, phone_m036_bundle.CHILD_NAMES, "no new child flag")
        profile = json.loads((_REPO / "config/m036-bundle-profile.json").read_text(encoding="utf-8"))
        self.assertEqual(profile["apps"]["voice"]["config"][POLICY], "fresh")
        self.assertNotIn(POLICY, [c["name"] for c in profile["apps"]["voice"]["children"]])

    def test_fingerprint_covers_the_value(self):
        self.assertEqual(phone_m036_bundle.fingerprint({**ALL_ON, POLICY: "fresh"}),
                         phone_m036_bundle.fingerprint(ALL_ON), "unset = the pinned default")
        self.assertNotEqual(phone_m036_bundle.fingerprint({**ALL_ON, POLICY: "none"}),
                            phone_m036_bundle.fingerprint(ALL_ON), "the rollback is visible")


# ── Step 2: the three re-pinned schedules (default fresh; rollback arm) ───


class TestEssentialRepairOnResumedLeg(_ResumedLeg, s07._S07Coordinator):
    def test_essential_repair_on_a_resumed_leg_gets_a_fresh_allowance(self):
        # The entry key (owed at the restored cursor) is repaired once, with
        # exactly the wording, prompt and ledger of a never-dropped leg.
        fresh = s07.TestEssentialRepairCoordinator(
            "test_owner_scenario_unrelated_notice_then_thirty_days")
        _off, never_dropped = fresh.case([s07.UNRELATED, "Thirty days."])
        for value in DEFAULT_VALUES:
            with self.subTest(policy=value):
                self.POLICY_VALUE = value
                off, on = self.case([s07.UNRELATED, "Thirty days."])
                self.assertEqual(on["s07"], ["essential_hold", "essential_reconnect_entry_key"])
                self.assertEqual(on["ledger"], (1, 1))
                self.assertEqual(on["keys"], ["k1"])
                self.assertEqual(on["outcomes"], ["asked_answered"])
                self.assertEqual(on["trace"][0]["fallback"], s07.NOTICE_LINE)
                self.assertEqual(on["trace"], never_dropped["trace"], "same wording and prompts")
                self.assertEqual(on["boundaries"], never_dropped["boundaries"])
                self.assertNotEqual(on["keys"], off["keys"], "non-vacuous: baseline differs")

    def test_rollback_none_keeps_no_essential_repair_on_a_resumed_leg(self):
        for value in ROLLBACK_VALUES:
            with self.subTest(policy=value):
                self.POLICY_VALUE = value
                off, on = self.case([s07.UNRELATED, "Thirty days."])
                self.assertEqual(on["keys"], off["keys"])
                self.assertEqual(on["outcomes"], off["outcomes"])
                self.assertEqual(on["answer_reasks"], off["answer_reasks"])
                self.assertEqual(on["ledger"], (0, 0), "nothing reserved on the shared ledger")
                self.assertEqual(on["s07"], ["essential_budget_unknown"])
                self.assertNotIn(s07.NOTICE_LINE, [row["fallback"] for row in on["trace"]])

    def test_second_unrelated_reply_on_the_same_leg_is_exhausted(self):
        _off, on = self.case([s07.UNRELATED, s07.GARBLE, "Thirty days."])
        self.assertEqual(on["s07"], ["essential_hold", "essential_reconnect_entry_key",
                                     "essential_exhausted"])
        self.assertEqual(on["ledger"], (1, 1), "one probe per key per leg")
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertEqual(on["outcomes"][0], "asked_unanswered")
        fallbacks = [row["fallback"] for row in on["trace"]]
        self.assertEqual(fallbacks.count(s07.NOTICE_LINE), 1, "the repair line is heard once")

    def test_mistyped_value_keeps_fresh_and_warns_once_on_the_resumed_leg(self):
        self.POLICY_VALUE = "nnone"
        on = self.run_virtual(lambda clock: self._logs_run([s07.UNRELATED, s07.GARBLE]), s07.ON)
        self.assertEqual(on["s07"], ["essential_hold", "essential_reconnect_entry_key",
                                     "essential_exhausted"])
        self.assertEqual(on["policy_logs"], ["reconnect_probes_unrecognized"])

    async def _logs_run(self, turns):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            for text in turns:
                await self.turn(hooks, text)
                await asyncio.sleep(.05)
                self.deliver(hooks, agent._endpointing_reply_snapshot.get("fallback") or "")
            await asyncio.sleep(.8)
            return {"s07": s07._categories(hooks),
                    "policy_logs": _logged(hooks, "phone_reconnect_probes")}
        finally:
            await self.close(hooks)


class TestEssentialRepairCapsOnResumedLeg(_ResumedLeg, s07._S07Coordinator):
    def test_per_leg_essential_cap_is_two_and_only_the_entry_key_is_flagged(self):
        turns = [s07.UNRELATED, "Thirty days.", s07.GARBLE, "Current is 6 lakhs.", s07.UNRELATED]
        _off, on = self.case(turns)
        self.assertEqual(on["keys"], ["k1", "k2", "k3"])
        self.assertEqual(on["ledger"], (2, 2))
        self.assertEqual(on["s07"], ["essential_hold", "essential_reconnect_entry_key",
                                     "essential_hold", "essential_exhausted"])
        self.assertEqual(on["answer_reasks"], {"k1": 1, "k2": 1})


class TestEssentialRepairCoalescedOnResumedLeg(_ResumedLeg, s07._S07Coordinator):
    """The coalesced split-final site (`_essential_repair_coalesced`)."""

    QUESTIONS = (("k1", s07.OFFICE_Q), ("k2", s07.NOTICE_Q), ("k3", s07.CURRENT_Q))
    ANSWER = "My notice period is thirty days."
    CORRECTION_LINE = (phone.PHONE_ESSENTIAL_CORRECTION_LEAD + " "
                       + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)

    def _split(self, clock):
        return self.run_turns(clock, [s07.PREVIOUS_ROLE_ANSWER, "Sorry, correction:", self.ANSWER],
                              fragment=(1, "five years, not six."))

    def test_split_final_is_repaired_under_the_default(self):
        on = self.run_virtual(self._split, s07.ON)
        self.assertIn("essential_split_final_held", on["s07"])
        self.assertIn("essential_hold", on["s07"])
        self.assertNotIn("essential_budget_unknown", on["s07"])
        # k2 is after the entry key (k1): provably unspent, never flagged.
        self.assertNotIn("essential_reconnect_entry_key", on["s07"])
        self.assertIn(self.CORRECTION_LINE, [t["fallback"] for t in on["trace"]])
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertEqual(on["ledger"], (1, 1))
        self.RESUMED = False
        never_dropped = self.run_virtual(self._split, s07.ON)
        self.assertEqual(on["boundaries"], never_dropped["boundaries"])
        self.assertEqual(on["trace"], never_dropped["trace"])
        self.assertEqual(on["s07"], never_dropped["s07"])

    def test_split_final_rollback_keeps_the_fail_closed_rule(self):
        self.POLICY_VALUE = "none"
        on = self.run_virtual(self._split, s07.ON)
        self.assertEqual(on["s07"], ["essential_budget_unknown"])
        self.assertEqual(on["ledger"], (0, 0))
        off = self.run_virtual(self._split, s07.OFF)
        self.assertEqual(on["keys"], off["keys"])


class TestGeneralFollowupOnResumedLeg(_ResumedLeg, s13._S13Coordinator):
    def test_general_followup_on_a_resumed_leg_at_cursor_zero(self):
        # Cursor 0 and nothing completed: the entry key gets ONE follow-up.
        fresh = s13.TestGeneralFollowupAdmission("test_unknown_connected_time_refuses")
        _off, never_dropped = fresh.case(["Around 120 calls daily."])
        for value in DEFAULT_VALUES:
            with self.subTest(policy=value):
                self.POLICY_VALUE = value
                off, on = self.case(["Around 120 calls daily."])
                self.assertEqual(on["s13"], ["general_hold", "general_reconnect_entry_key"])
                self.assertEqual(on["ledger"], (1, 0))
                self.assertEqual(on["held"], "k1")
                self.assertEqual(on["keys"], [], "nothing commits while the follow-up is asked")
                self.assertEqual(on["trace"], never_dropped["trace"], "same wording and prompts")
                self.assertNotEqual(on["keys"], off["keys"], "non-vacuous: baseline commits")

    def test_rollback_none_keeps_no_general_followup_on_a_resumed_leg_at_cursor_zero(self):
        # Cursor 0 and nothing completed: S13's restored-progress check alone
        # would admit a probe that an earlier leg may already have spent.
        for value in ROLLBACK_VALUES:
            with self.subTest(policy=value):
                self.POLICY_VALUE = value
                off, on = self.case(["Around 120 calls daily."])
                self.assertEqual(on["keys"], off["keys"])
                self.assertEqual(on["outcomes"], off["outcomes"])
                self.assertEqual(on["answer_reasks"], off["answer_reasks"])
                self.assertEqual(on["ledger"], (0, 0))
                self.assertEqual(on["s13"], ["general_budget_unknown"])
                self.assertIsNone(on["held"])

    def test_reply_to_the_followup_is_accepted_and_never_probed_again(self):
        _off, on = self.case(["Around 120 calls daily.", "About three hours."])
        self.assertEqual(on["s13"], ["general_hold", "general_reconnect_entry_key",
                                     "general_response_accepted"])
        self.assertEqual(on["ledger"], (1, 0))
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"])


class TestRestoredProgressNoResumedEvent(_ResumedLeg, s13._S13Coordinator):
    """Restored progress (cursor 1, k0 completed) without consent.resumed."""

    RESUMED = False
    QUESTIONS = (("k0", s13.NEXT_Q), ("k1", s13.Q["q3"]), ("k2", s13.NEXT_Q))
    STATE_EXTRA = {"cursor": 1, "completed": ["k0"]}

    def test_entry_key_gets_one_followup_and_the_completed_key_is_never_touched(self):
        _off, on = self.case(["Around 120 calls daily."])
        self.assertEqual(on["s13"], ["general_hold", "general_reconnect_entry_key"])
        self.assertEqual(on["held"], "k1")
        self.assertEqual(on["ledger"], (1, 0))
        self.assertNotIn("k0", on["keys"])
        self.assertTrue(all(d.question_key != "k0" for d in on["consumed"]))
        self.assertEqual(on["decision"].question_key, "k1")


class TestFourOwedKeysOnResumedLeg(_ResumedLeg, s13._S13Coordinator):
    """A resumed leg (k0 saved before the drop) with owed essential and
    compound keys: the per-leg caps hold."""

    QUESTIONS = (("k0", s13.NEXT_Q), ("k1", s07.NOTICE_Q), ("k2", s07.CURRENT_Q),
                 ("k3", s07.EXPECTED_Q), ("k4", s13.Q["q3"]), ("k5", s13.Q["q9"]))
    STATE_EXTRA = {"cursor": 1, "completed": ["k0"]}

    def test_per_leg_caps_hold_and_no_decision_touches_a_completed_key(self):
        turns = [s07.UNRELATED, "Thirty days.", s07.GARBLE, "Current is 6 lakhs.",
                 s07.UNRELATED, "Around 120 calls daily.", "About three hours.",
                 "I live in Pune."]
        # (S07 on with S13 off legitimately differs from baseline here.)
        _off, on = self.case(turns, s06_controls=True)
        self.assertEqual(on["ledger"], (3, 2), "three per leg, two essential")
        self.assertEqual(on["s07"], ["essential_hold", "essential_reconnect_entry_key",
                                     "essential_hold", "essential_exhausted"])
        self.assertEqual(on["s13"].count("general_hold"), 1)
        self.assertNotIn("general_reconnect_entry_key", on["s13"], "k4 is not the entry key")
        # The fourth probe (k5's missing relocation part) is refused by the
        # per-leg pool, never asked.
        self.assertEqual(on["s13"][-1], "general_exhausted")
        self.assertNotIn("k0", on["keys"])
        self.assertTrue(all(d.question_key != "k0" for d in on["consumed"]))
        self.assertEqual(len(set(on["keys"])), len(on["keys"]), "no key committed twice")


# ── Step 4: byte identity (never-dropped leg; master / child off) ─────────


class _AllLogs:
    """Adds every log call of the run, so traces compare byte for byte."""

    async def run_turns(self, clock, turns, **kwargs):
        captured = {}
        snapshot = type(self).snapshot

        def capture(agent, client, hooks):
            captured["logs"] = [
                (level, call.args, sorted(call.kwargs.items()))
                for level in ("debug", "info", "warn", "error")
                for call in getattr(hooks["log"], level).call_args_list
            ]
            return snapshot(agent, client, hooks)
        self.snapshot = capture
        try:
            result = await super().run_turns(clock, turns, **kwargs)
        finally:
            del self.snapshot
        result["logs"] = captured["logs"]
        return result


class TestNeverDroppedLegIsByteIdentical(_AllLogs, _ResumedLeg, s13._S13Coordinator):
    RESUMED = False
    QUESTIONS = (("k1", s07.NOTICE_Q), ("k2", s13.Q["q3"]), ("k3", s13.NEXT_Q))
    TURNS = [s07.UNRELATED, "Thirty days.", "Around 120 calls daily.", "About three hours."]

    def _all_values(self, profile):
        results = {}
        for value in (*DEFAULT_VALUES, *ROLLBACK_VALUES, "nnone", ""):
            self.POLICY_VALUE = value
            results[value] = self.run_virtual(
                lambda clock: self.run_turns(clock, self.TURNS), profile)
        return results

    def test_fresh_leg_trace_prompts_logs_and_ledger_identical_under_every_value(self):
        for label, profile in (("S06+S07+S13", s13.ON), ("all children", ALL_ON)):
            with self.subTest(profile=label):
                results = self._all_values(profile)
                unset = results[None]
                self.assertIn("essential_hold", unset["s07"], "non-vacuous: probes run")
                self.assertIn("general_hold", unset["s13"])
                for value, result in results.items():
                    self.assertEqual(result, unset, value)
                    self.assertNotIn("reconnect", json.dumps(result["s07"] + result["s13"]))
                    self.assertNotIn("phone_reconnect_probes",
                                     json.dumps(result["logs"], default=str))

    def test_master_off_and_child_off_identical_under_every_value_on_a_resumed_leg(self):
        self.RESUMED = True
        for profile in (s13.OFF, s13.MASTER_OFF, s13.PREREQ_OFF,
                        {**s13.ON, s07.FLAG: "off", s13.FLAG: "off"}):
            with self.subTest(profile=profile):
                results = self._all_values(profile)
                for value, result in results.items():
                    self.assertEqual(result, results[None], value)
                    self.assertEqual(result["s07"], [])
                    self.assertNotIn("general_hold", result["s13"])


# ── Step 6: two-leg harness (real teardown, leg 2 from leg 1's commits) ──


class _DurableClient(fixtures.FakeEventClient):
    """Records which boundaries the server APPLIED (what /assessment/start
    returns on the next leg)."""

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.applied: list[str] = []
        self.cursor: int | None = None

    async def commit_boundary(self, *args, **kwargs):
        outcome = await super().commit_boundary(*args, **kwargs)
        if getattr(outcome, "ok", False):
            self.applied.append(self.boundaries[-1]["question_key"])
            if isinstance(getattr(outcome, "cursor", None), int):
                self.cursor = outcome.cursor
        return outcome


class _TwoLegHarness(_ResumedLeg, s13._S13Coordinator):
    async def leg(self, turns, *, resumed, progress, commits=None):
        """One call leg that ends by a dropped line. `progress` = (cursor,
        completed) as the server recorded it."""
        self.RESUMED = resumed
        self.STATE_EXTRA = {"cursor": progress[0], "completed": list(progress[1])}
        client = _DurableClient(commits=commits)
        agent, session, state, client, hooks = await self.coordinator(client=client)
        try:
            hooks["assistant_delivery_complete"].set()
            fallbacks = []
            for text in turns:
                await self.turn(hooks, text)
                await asyncio.sleep(.05)
                fallback = agent._endpointing_reply_snapshot.get("fallback") or ""
                fallbacks.append(fallback)
                self.deliver(hooks, fallback)
            await asyncio.sleep(.8)
            held_at_drop = agent._general_followup["key"]
            # The line drops: the leg's own teardown runs in full (the
            # pending-commit wait, then S13's terminal flush).
            hooks["close_event"].set()
            await asyncio.wait_for(asyncio.shield(hooks["task"]), timeout=3600)
            ledger = agent._spontaneous_probe_ledger
            cursor = client.cursor if client.cursor is not None else progress[0]
            return {
                "s07": s07._categories(hooks), "s13": s13._categories(hooks),
                "ledger": (ledger.total, ledger.essential_total),
                "spent": {key: ledger.spent_for(key) for key, _ in self.QUESTIONS},
                "applied": list(client.applied), "keys": list(client.committed_keys),
                "consumed": list(agent._clarification_consumed),
                "fallbacks": fallbacks, "held_at_drop": held_at_drop,
                "next": (cursor, list(progress[1]) + list(client.applied)),
            }
        finally:
            await self.close(hooks)

    def legs(self, plan, profile=s13.ON, commits=None):
        """plan: [turns per leg]; leg 1 is fresh, each later leg resumes on the
        progress the previous leg's server actually recorded."""
        progress = (0, [])
        out = []
        for index, turns in enumerate(plan):
            result = self.run_virtual(
                lambda clock, turns=turns, index=index, progress=progress: self.leg(
                    turns, resumed=index > 0, progress=progress,
                    commits=commits if index == 0 else None), profile)
            out.append(result)
            progress = result["next"]
        return out


class TestTwoLegGeneralFollowup(_TwoLegHarness):
    QUESTIONS = (("k1", s13.Q["q3"]), ("k2", s13.NEXT_Q))

    def test_followup_held_at_the_drop_is_flushed_and_never_asked_again(self):
        leg1, leg2 = self.legs([["Around 120 calls daily."],
                                ["I was a team lead at an edtech firm."]])
        self.assertEqual(leg1["held_at_drop"], "k1", "the follow-up was pending at the drop")
        self.assertIn("general_terminal_flush", leg1["s13"])
        self.assertEqual(leg1["applied"], ["k1"], "the real flush saved the first answer")
        self.assertEqual(leg1["next"], (1, ["k1"]))
        self.assertEqual(leg2["s13"], [], "leg 2 starts past k1: no follow-up decision")
        self.assertNotIn("k1", leg2["keys"], "the saved answer is never re-asked")
        self.assertEqual(leg2["applied"], ["k2"])
        self.assertTrue(all(d.question_key != "k1" for d in leg2["consumed"]))

    def test_flush_failure_allows_exactly_one_followup_on_the_next_leg(self):
        failed = phone.PhoneApiOutcome(False, "transport")
        leg1, leg2 = self.legs([["Around 120 calls daily."],
                                ["Around 120 calls daily.", "About three hours."]],
                               commits={"k1": failed})
        self.assertIn("general_terminal_flush_failed", leg1["s13"])
        self.assertEqual(leg1["applied"], [])
        self.assertEqual(leg1["next"], (0, []))
        self.assertEqual(leg2["s13"], ["general_hold", "general_reconnect_entry_key",
                                       "general_response_accepted"])
        self.assertEqual(leg2["ledger"], (1, 0))
        self.assertEqual(leg2["applied"], ["k1"])

    def test_rollback_none_after_a_failed_flush_asks_nothing(self):
        self.POLICY_VALUE = "none"
        failed = phone.PhoneApiOutcome(False, "transport")
        _leg1, leg2 = self.legs([["Around 120 calls daily."], ["Around 120 calls daily."]],
                                commits={"k1": failed})
        self.assertEqual(leg2["s13"], ["general_budget_unknown"])
        self.assertEqual(leg2["ledger"], (0, 0))


class TestTwoLegEssentialRepair(_TwoLegHarness):
    QUESTIONS = (("k1", s07.NOTICE_Q), ("k2", s07.CURRENT_Q), ("k3", s07.EXPECTED_Q))

    def test_drop_during_the_repair_gives_at_most_one_repair_on_the_next_leg(self):
        leg1, leg2 = self.legs([[s07.UNRELATED], [s07.UNRELATED, s07.GARBLE, "Ten lakhs."]])
        self.assertEqual(leg1["s07"], ["essential_hold"])
        self.assertEqual(leg1["applied"], [], "a held S07 repair commits nothing at the drop")
        self.assertEqual(leg2["s07"], ["essential_hold", "essential_reconnect_entry_key",
                                       "essential_exhausted"])
        self.assertEqual(leg2["spent"]["k1"], 1)
        self.assertEqual(leg2["fallbacks"].count(s07.NOTICE_LINE), 1)
        self.assertEqual(leg2["applied"], ["k1", "k2"])

    def test_answered_before_the_drop_is_never_repaired_again(self):
        leg1, leg2 = self.legs([[s07.UNRELATED, "Thirty days."], [s07.GARBLE, "Ten lakhs."]])
        self.assertEqual(leg1["applied"], ["k1"])
        self.assertEqual(leg1["next"], (1, ["k1"]))
        # Leg 2 enters on k2 (the CTC question): its one repair is k2's.
        self.assertEqual(leg2["s07"], ["essential_hold", "essential_reconnect_entry_key"])
        self.assertEqual(leg2["spent"], {"k1": 0, "k2": 1, "k3": 0})
        self.assertNotIn("k1", leg2["keys"])
        self.assertTrue(all(d.question_key != "k1" for d in leg2["consumed"]))

    def test_five_legs_entering_on_one_key_give_exactly_one_probe_per_leg(self):
        # Design challenge MUST 2: the line drops during the repair on every leg.
        legs = self.legs([[s07.UNRELATED]] * 5 + [[s07.UNRELATED, s07.GARBLE]])
        for index, leg in enumerate(legs):
            with self.subTest(leg=index + 1):
                self.assertEqual(leg["ledger"], (1, 1), "exactly one probe on this leg")
                self.assertEqual(leg["fallbacks"].count(s07.NOTICE_LINE), 1, "never twice")
                self.assertEqual(leg["s07"][0], "essential_hold")
                self.assertEqual(leg["s07"][1:2], ["essential_reconnect_entry_key"] if index
                                 else [])
        self.assertEqual([leg["applied"] for leg in legs], [[]] * 5 + [["k1"]])
        self.assertEqual(legs[-1]["s07"][-1], "essential_exhausted")


# ── Step 7: nothing owed; time admission on a resumed leg ─────────────────


class TestNothingOwedOnResumedLeg(_ResumedLeg, s13._S13Coordinator):
    QUESTIONS = (("k1", s07.NOTICE_Q), ("k2", s13.Q["q3"]))
    STATE_EXTRA = {"cursor": 2, "completed": ["k1", "k2"]}

    def test_no_s07_or_s13_decision_with_nothing_owed(self):
        on = self.run_virtual(lambda clock: self.run_turns(
            clock, [s07.UNRELATED, "Around 120 calls daily."]), s13.ON)
        self.assertEqual(on["s07"], [])
        self.assertEqual(on["s13"], [])
        self.assertEqual(on["ledger"], (0, 0))
        self.assertEqual(on["keys"], [])


class TestTimeAdmissionOnResumedLeg(_ResumedLeg, s07._S07Coordinator):
    def test_unset_anchor_is_still_unknown_time(self):
        self.COORDINATOR_EXTRA = {"connected_anchor_ms": [None]}
        on = self.run_virtual(lambda clock: self.run_turns(clock, [s07.UNRELATED]), s07.ON)
        self.assertEqual(on["s07"], ["essential_time_unknown"])
        self.assertEqual(on["ledger"], (0, 0))

    def test_window_counts_from_this_legs_answer(self):
        # Owner (2026-11-29): the 7-minute window restarts on each leg.
        anchor = [None]
        self.COORDINATOR_EXTRA = {"connected_anchor_ms": anchor}

        def answered(seconds_ago):
            async def scenario(clock):
                anchor[0] = int(round((agent_mod.time.time() - seconds_ago) * 1000))
                return await self.run_turns(clock, [s07.UNRELATED])
            return scenario
        fresh = self.run_virtual(answered(5.0), s07.ON)
        self.assertEqual(fresh["s07"], ["essential_hold", "essential_reconnect_entry_key"])
        late = self.run_virtual(
            answered(phone.PHONE_SPONTANEOUS_PROBE_MAX_CONNECTED_SEC + 1), s07.ON)
        self.assertEqual(late["s07"], ["essential_connected_elapsed"])


# ── Residuals pinned (design challenge SHOULD 1 / SHOULD 2) ───────────────


class TestRejoinChatterOnResumedLeg(_ResumedLeg, s13._S13Coordinator):
    """S16 off: rejoin chatter is the first reply to the owed question."""

    QUESTIONS = (("k1", s07.CURRENT_Q), ("k2", s13.Q["q3"]))
    CHATTER = "Sorry, the network dropped, yes go ahead."

    def test_chatter_on_an_essential_question_does_not_spend_the_repair(self):
        # The chatter names the line: S07 abstains on it (no "didn't quite
        # catch that" after the candidate's own apology) and no allowance is
        # spent. The reply is handled exactly as on a never-dropped leg and as
        # baseline (pre-existing, not lane L: with S16 off the chatter is
        # recorded as an unanswered CTC reply).
        off, on = self.case([self.CHATTER, s07.UNRELATED])
        self.assertEqual(on["s07"], [])
        self.assertEqual(on["ledger"], (0, 0))
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["outcomes"], off["outcomes"])
        self.RESUMED = False
        _off, never_dropped = self.case([self.CHATTER, s07.UNRELATED])
        self.assertEqual(on["trace"], never_dropped["trace"])
        self.assertEqual(on["boundaries"], never_dropped["boundaries"])


class TestEarlierLegWordsAreUnknown(_ResumedLeg, s13._S13Coordinator):
    """Known residual (design challenge SHOULD 1): a part the candidate gave
    on an EARLIER leg is not known to this leg (S23's ledger is per leg and
    the restored turns are not read), so S13 may ask for it once here."""

    QUESTIONS = (("k1", s13.Q["q9"]), ("k2", s13.NEXT_Q))

    def test_part_given_on_an_earlier_leg_can_be_asked_once(self):
        _off, on = self.case(["As I said, I'm in Pune.", "Yes, I can relocate."])
        self.assertEqual(on["s13"][:2], ["general_hold", "general_reconnect_entry_key"])
        self.assertEqual(on["ledger"], (1, 0))
        self.assertEqual(on["keys"], ["k1"])


# ── Step 5 / SHOULD 6: S16 on (continuity line, rejoin ack, delivery) ─────


class _GatedSession(fixtures._InertSession):
    """The FIRST `say` (the continuity line) plays until released."""

    def __init__(self):
        super().__init__()
        self.release = asyncio.Event()
        self.playing = asyncio.Event()

    def say(self, text, **kwargs):
        self.spoken.append(text)
        self.say_calls.append({"text": text, **kwargs})
        session = self
        first = len(self.say_calls) == 1

        class _Handle:
            interrupted = False

            async def wait_for_playout(self_inner):
                if first:
                    session.playing.set()
                    await session.release.wait()
        return _Handle()


def _reconnect_rephrase(text, **_kwargs):
    return f"Picking that back up: {text}"


class TestS16OnResumedLeg(unittest.IsolatedAsyncioTestCase):
    PROFILE = {**s07.ON, RECONNECT: "on"}

    async def _start(self, policy=None):
        env = patch.dict(os.environ, self.PROFILE)
        env.start()
        self.addCleanup(env.stop)
        chosen = _policy(policy)
        chosen.__enter__()
        self.addCleanup(chosen.__exit__, None, None, None)

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions

        agent = phone.phone_agent_class(BaseAgent)(
            "instructions", client=fixtures.FakeEventClient(),
            attempt_id=fixtures._ATTEMPT_ID, say=AsyncMock(), native_turns=True,
            turn_mode="toolless",
        )
        session = _GatedSession()
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None}
            for key, text in (("k1", s07.NOTICE_Q), ("k2", s07.CURRENT_Q))
        ])
        client = fixtures.FakeEventClient()
        self.delivered = asyncio.Event()
        self.spy = MagicMock(wraps=agent_mod._log)
        for target in (
            patch.object(agent_mod, "_log", self.spy),
            patch.object(phone, "phone_rephrase_reconnect_question",
                         AsyncMock(side_effect=_reconnect_rephrase)),
            patch.object(phone, "phone_rephrase_first_question",
                         AsyncMock(side_effect=lambda text, **_k: text)),
            patch.object(agent_mod, "_delete_livekit_room", new_callable=AsyncMock),
        ):
            target.start()
            self.addCleanup(target.stop)
        task = asyncio.ensure_future(agent_mod._run_native_phone_screening(
            session=session, agent=agent, events=client, state=state,
            attempt_id=fixtures._ATTEMPT_ID, session_id=fixtures._SESSION_ID,
            room_name=fixtures._PHONE_ROOM,
            result=phone.PhoneGateResult(phone.CLASSIFY_HUMAN, assessment_allowed=True,
                                         events=list(RESUMED_EVENTS)),
            latest_assistant=[None], latest_assistant_anchor=[None],
            latest_candidate_anchor=[None], candidate_end_requested=asyncio.Event(),
            reply_started=asyncio.Event(), speech_first_audio=asyncio.Event(),
            speech_sequence=[0], reply_handle=[None],
            assistant_delivery_complete=self.delivered,
            candidate_activity=asyncio.Event(), agent_listening=asyncio.Event(),
            agent_activity_changed=asyncio.Event(),
            close_event=asyncio.Event(), turn_mode="toolless", latency_state={},
        ))
        self.addAsyncCleanup(self._teardown, task)
        return agent, session, state, client

    async def _teardown(self, task):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        for _ in range(10):
            await asyncio.sleep(0)

    async def _turn(self, agent, text):
        message = types.SimpleNamespace(text_content=text, metrics=None)
        try:
            await agent._on_user_turn(text, message, types.SimpleNamespace(items=[]))
        except sys.modules["livekit.agents"].StopResponse:
            return "stopped"
        return "routed"

    async def _wait(self, predicate):
        for _ in range(400):
            if predicate():
                return
            await asyncio.sleep(0)
        self.fail("condition never reached")

    def _categories(self, error_type):
        return [c.kwargs.get("error_category")
                for c in self.spy.info.call_args_list + self.spy.warn.call_args_list
                if c.kwargs.get("error_type") == error_type]

    async def _owed_question_delivered(self, agent, session):
        session.release.set()
        await self._wait(lambda: agent._native_preloop_done.is_set())
        await self._wait(self.delivered.is_set)

    async def test_rejoin_yes_is_swallowed_then_one_model_worded_repair(self):
        agent, session, state, client = await self._start()
        await self._wait(lambda: session.playing.is_set())
        self.assertEqual(await self._turn(agent, "Yes, I can hear you."), "stopped")
        self.assertIn("reconnect_rejoin_ack", self._categories("phone_turn_drop"))
        self.assertEqual(self._categories("phone_essential_repair"), [], "the ack is no probe")
        self.assertEqual(agent._spontaneous_probe_ledger.total, 0)
        await self._owed_question_delivered(agent, session)
        owed = state.question_at(0)
        self.assertEqual(session.spoken[1], _reconnect_rephrase(owed.spoken_text))
        await self._turn(agent, s07.UNRELATED)
        self.assertEqual(self._categories("phone_essential_repair"),
                         ["essential_hold", "essential_reconnect_entry_key"])
        self.assertEqual(agent._spontaneous_probe_ledger.total, 1)
        # The wording is the existing S07 line, byte for byte (no new text).
        self.assertEqual(agent._endpointing_reply_snapshot.get("fallback"), s07.NOTICE_LINE)
        self.assertEqual(client.committed_keys, [])

    async def test_reply_before_the_owed_question_is_delivered_is_never_probed(self):
        agent, session, _state, _client = await self._start()
        await self._wait(lambda: session.playing.is_set())
        # An unrelated sentence over the continuity line: the owed question
        # has not begun, so there is no delivered ask behind it. It is taken
        # by the interrupted-recovery path and never reaches S07 at all (no
        # S07 decision of any kind). The real-SDK counterpart, including the
        # owed question itself being cut, is
        # test_m036_simulator_sdk.TestCutOwedQuestionOnAResumedLeg.
        await self._turn(agent, s07.UNRELATED)
        self.assertEqual(self._categories("phone_essential_repair"), [])
        self.assertEqual(agent._spontaneous_probe_ledger.total, 0)

    async def test_rollback_none_with_s16_on_asks_nothing(self):
        agent, session, _state, _client = await self._start(policy="none")
        await self._wait(lambda: session.playing.is_set())
        await self._owed_question_delivered(agent, session)
        await self._turn(agent, s07.UNRELATED)
        self.assertEqual(self._categories("phone_essential_repair"), ["essential_budget_unknown"])
        self.assertEqual(agent._spontaneous_probe_ledger.total, 0)


class TestFreshLegControls(unittest.TestCase):
    """Non-vacuity: the same schedules DO probe on a fresh leg."""

    def test_fresh_leg_essential_repair_still_holds(self):
        case = s07.TestEssentialRepairCoordinator("test_owner_scenario_unrelated_notice_then_thirty_days")
        _off, on = case.case([s07.UNRELATED, "Thirty days."])
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["ledger"], (1, 1))

    def test_fresh_leg_general_followup_still_holds(self):
        case = s13.TestGeneralFollowupAdmission("test_unknown_connected_time_refuses")
        _off, on = case.case(["Around 120 calls daily."])
        self.assertNotIn("general_budget_unknown", on["s13"])
        self.assertEqual(on["ledger"], (1, 0))


class TestReconnectProbeLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_reconnect_probes"}


# ── Integration 4d: S13's default MODEL wording on a resumed leg ──────────
#
# The S13 harness (and so every resumed-leg S13 class above) pins the fixed
# wording, the rollback value. The bundle default is PHONE_FOLLOWUP_WORDING
# =model, so on a resumed leg the fresh allowance takes the model-worded
# path. These pin that path: the same hold, authorization and delivery check
# as a never-dropped leg plus the content-free entry-key log; the rollback
# value `none` still asks nothing new; a drifted model line is never replayed
# on a repeat (int4c M3) on the resumed leg either. The bot lines are
# scripted stand-ins for model output, never evidence of model wording.


class _ResumedModelWording(_ResumedLeg, wording_flow._Case):
    async def coordinator(self, **kwargs):
        result = await _ResumedLeg.coordinator(self, **kwargs)
        self._session = result[1]  # the golden recorders read the session
        return result


class TestModelWordedFollowupOnResumedLeg(_ResumedModelWording):
    FIRST = "I used to handle around 120 calls daily."
    LINE = "120 calls is a full day. And how much talk time did you average?"
    MISSING = "they have not yet said about how much talk time they averaged per day"

    def _run(self, turns, bot, *, resumed=True, policy=None, profile=wording_flow.MODEL):
        self.RESUMED, self.POLICY_VALUE = resumed, policy
        return self.go(wording_flow.PAIR("q3"), turns, profile=profile, bot=bot)

    def _model_authorizations(self, result):
        return [row for row in result["authorized"]
                if row[1].get("control_text") == agent_mod.PHONE_GENERAL_FOLLOWUP_MODEL_CONTROL]

    def test_default_model_wording_holds_one_model_worded_followup(self):
        turns = [self.FIRST, "About three hours."]
        fresh = self._run(turns, [self.LINE], resumed=False)
        for profile in (wording_flow.MODEL, wording_flow.DEFAULT):
            for value in DEFAULT_VALUES:
                with self.subTest(profile=profile.get("PHONE_FOLLOWUP_WORDING"), policy=value):
                    on = self._run(turns, [self.LINE], policy=value, profile=profile)
                    self.assertEqual(on["wording_logs"], ["followup_wording_model"])
                    self.assertEqual(on["s13"][:2], ["general_hold", "general_reconnect_entry_key"])
                    self.assertIn("general_followup_delivered", on["s13"])
                    self.assertIn("general_response_accepted", on["s13"])
                    self.assertNotIn("general_budget_unknown", on["s13"])
                    self.assertEqual(
                        [c for c in on["s13"] if c != "general_reconnect_entry_key"], fresh["s13"],
                        "the resumed leg differs from a never-dropped leg only by the entry-key log",
                    )
                    self.assertEqual(on["trace"], fresh["trace"], "same instructions and prompts")
                    held = on["trace"][0]
                    self.assertIn(
                        wording_flow.model_instruction(
                            "about how much talk time they averaged per day",
                            ["roughly how many calls they handled per day"], "q3.talk_time",
                        ) + wording_flow.RIDER,
                        held["instructions"],
                    )
                    for text in wording_flow.FIXED_TEXTS:
                        self.assertNotIn(text, held["instructions"], "never a code-authored follow-up")
                    authorized = self._model_authorizations(on)
                    self.assertEqual(len(authorized), 1, "one model-worded follow-up")
                    self.assertEqual(authorized[0][0], on["questions"][0])
                    self.assertEqual(on["ledger"], (1, 0))
                    self.assertEqual(on["keys"], ["k1"])
                    words = self.words(on, "k1")
                    self.assertIn(self.FIRST, words)
                    self.assertIn("About three hours.", words)

    def test_rollback_none_asks_no_model_worded_followup(self):
        turns = [self.FIRST, "About three hours."]
        for value in ROLLBACK_VALUES:
            with self.subTest(policy=value):
                on = self._run(turns, [self.LINE], policy=value)
                self.assertEqual(on["s13"], ["general_budget_unknown"])
                self.assertEqual(self._model_authorizations(on), [])
                self.assertEqual(on["ledger"], (0, 0))
                self.assertIsNone(on["held"])
                self.assertEqual(on["keys"], ["k1", "k2"], "the plan moves on as before")

    def test_drifted_model_line_is_never_replayed_on_a_repeat(self):
        drifted = "And how many calls was that per day?"
        on = self._run([self.FIRST, "Sorry, can you repeat that please", "Three hours."],
                       ["Got it. " + drifted])
        repeat = on["trace"][1]
        self.assertNotIn(drifted, repeat["instructions"])
        self.assertNotIn(drifted, repeat["fallback"] or "")
        self.assertIn(self.MISSING, repeat["instructions"])
        self.assertIn("general_followup_repeat_reworded", on["s13"])
        self.assertIn("general_reconnect_entry_key", on["s13"])
        for text in wording_flow.FIXED_TEXTS:
            self.assertNotIn(text, repeat["instructions"])
        self.assertEqual(on["keys"], ["k1"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
