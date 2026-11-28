"""M036 integration: S07/S13 bot-initiated probes fail closed on a resumed leg.

The shared probe ledger (one probe per key, three per call, essential two)
and the probe clock live in memory for ONE leg. S16 records the
flag-independent fact `resumed_leg` (this leg's gate applied
`consent.resumed`). A resumed leg cannot know what an earlier leg spent or
how long it was connected, so neither S07 (essential repair) nor S13
(general follow-up) may open a NEW probe there, even at cursor 0 with no
completed key (S13's own restored-progress check cannot see that case).
Every arm keeps the inherited path; ON must equal OFF for everything
candidate-facing and durable. Synthetic, no providers.
"""
from __future__ import annotations

import functools
import unittest
from unittest.mock import patch

from tests import test_m036_essential_repair as s07
from tests import test_m036_general_followups as s13
from tests.test_phone_gate import _default_state, _make_native_coordinator
import agent as agent_mod
import phone

RECONNECT = "PHONE_NATURAL_RECONNECT"
RESUMED_EVENTS = ["call.answered", phone.CONSENT_RESUMED_EVENT]


def _pin_reconnect_off(profile):
    # The resumed fact is flag-independent; keep S16's own seam off so the
    # pre-loop speaks the baseline role line in every arm.
    return {**profile, RECONNECT: "off"}


def _resumed_start(**extra):
    real = agent_mod._run_native_phone_screening

    def start(*args, **kwargs):
        kwargs["result"] = phone.PhoneGateResult(
            phone.CLASSIFY_HUMAN, assessment_allowed=True, events=list(RESUMED_EVENTS),
        )
        return real(*args, latency_state={}, **{**extra, **kwargs})
    return start


class _ResumedLeg:
    """Mixin: the coordinator runs on a leg whose gate applied consent.resumed."""

    def run_virtual(self, scenario, profile=None):
        return super().run_virtual(scenario, _pin_reconnect_off(profile or {}))

    def _assert_resumed_fact(self, agent):
        seam = getattr(agent, "_m036_reconnect_seam", None)
        self.assertIsNotNone(seam, "S16 seam recorded on the agent")
        self.assertTrue(seam["resumed_leg"], "resumed fact is set with S16 off")
        self.assertFalse(seam["leg"], "S16's own continuity seam stays unarmed")


class TestEssentialRepairOnResumedLeg(_ResumedLeg, s07._S07Coordinator):
    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None}
            for key, text in self.QUESTIONS
        ])
        with patch.object(agent_mod, "_run_native_phone_screening",
                          _resumed_start(**self.COORDINATOR_EXTRA)):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        self._assert_resumed_fact(agent)
        hooks["latest_assistant"][0] = state.question_at(0).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def test_no_essential_repair_on_a_resumed_leg(self):
        off, on = self.case([s07.UNRELATED, "Thirty days."])
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["outcomes"], off["outcomes"])
        self.assertEqual(on["answer_reasks"], off["answer_reasks"])
        self.assertEqual(on["ledger"], (0, 0), "nothing reserved on the shared ledger")
        self.assertEqual(on["s07"], ["essential_budget_unknown"])
        self.assertNotIn(s07.NOTICE_LINE, [row["fallback"] for row in on["trace"]])


class TestGeneralFollowupOnResumedLeg(_ResumedLeg, s13._S13Coordinator):
    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None}
            for key, text in self.QUESTIONS
        ], **self.STATE_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening",
                          _resumed_start(**self.COORDINATOR_EXTRA)):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        self._assert_resumed_fact(agent)
        hooks["latest_assistant"][0] = state.question_at(state.cursor).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def test_no_general_followup_on_a_resumed_leg_at_cursor_zero(self):
        # Cursor 0 and nothing completed: S13's restored-progress check alone
        # would admit a probe that an earlier leg may already have spent.
        off, on = self.case(["Around 120 calls daily."])
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["outcomes"], off["outcomes"])
        self.assertEqual(on["answer_reasks"], off["answer_reasks"])
        self.assertEqual(on["ledger"], (0, 0))
        self.assertEqual(on["s13"], ["general_budget_unknown"])
        self.assertIsNone(on["held"])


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


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
