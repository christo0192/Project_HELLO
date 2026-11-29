"""M036 S20 (PHONE_REPAIR_BUDGET): the pinned S06 / S07 / S13 / budget-race
coordinator suites re-run with S20 ON. No providers.

Review M3 (stage 1): every existing suite pinned S20 OFF, so a behaviour
change S20 makes under those mechanisms was invisible. Each class below is an
inherited coordinator suite unchanged; the only difference is that every
master-ON arm also turns S20 ON through the real literal reader. The suites'
own expectations therefore pin "S20 ON behaves as today" for S06 requests,
S07 essential repair, S13 follow-ups and the budget races. Master-OFF arms
are untouched (S20 is inert there by construction).

Deliberate S20-ON deltas live in ``test_m036_repair_budget`` (the R2
reserved slot after a delivery re-ask, and the R4 commit-on-advance fence),
not here: none of these suites reaches them.
"""
from __future__ import annotations

import unittest

from tests import test_m036_essential_repair as s07
from tests import test_m036_general_followups as s13
from tests import test_m036_repair_budget as rb
from tests import test_m036_repair_budget_races as races
from tests import test_m036_repeat_presence as s06
from tests import test_m036_timing_bank as timing_bank

FLAG = "PHONE_REPAIR_BUDGET"
MASTER = "PHONE_M036_BUNDLE"


class _WithS20:
    """Mixin: every master-ON arm of the inherited suite also runs S20 ON."""

    forced_runs = 0

    def run_virtual(self, scenario, profile=None):
        values = dict(timing_bank._PROFILES[0] if profile is None else profile)
        if (values.get(MASTER) or "").strip().lower() == "on":
            values[FLAG] = "on"
            _WithS20.forced_runs += 1
        return super().run_virtual(scenario, values)


class TestS06SuiteWithS20(_WithS20, s06.TestRepeatPresenceCoordinator):
    pass


class TestS06LateRepeatWithS20(_WithS20, s06.TestLateRepeatAfterBareAck):
    pass


class TestS07SuiteWithS20(_WithS20, s07.TestEssentialRepairCoordinator):
    pass


class TestS07EarlierAnswerWithS20(_WithS20, s07.TestCorrectionAfterAnEarlierAnswer):
    pass


class TestS07DeliveryWithS20(_WithS20, s07.TestEssentialRepairDeliveryAndTime):
    pass


class TestS07CorrectionWithS20(_WithS20, s07.TestEssentialRepairCorrection):
    pass


class TestS07HoldFinalReviewWithS20(_WithS20, s07.TestCorrectionHoldFinalReview):
    pass


class TestS07SplitFinalWithS20(_WithS20, s07.TestSplitFinalCommitLandsFirst):
    pass


class TestS07Integration2WithS20(_WithS20, s07.TestFixIntegration2SplitAndCredit):
    pass


class TestS13SuiteWithS20(_WithS20, s13.TestGeneralFollowupCoordinator):
    pass


class TestS13RacesWithS20(_WithS20, s13.TestGeneralFollowupRaces):
    pass


class TestS13AdmissionWithS20(_WithS20, s13.TestGeneralFollowupAdmission):
    pass


class TestBudgetRacesWithS20Decision(_WithS20, races.TestDecisionConsumption):
    pass


class TestBudgetRacesWithS20Counters(_WithS20, races.TestCounterRaces):
    pass


class TestBudgetRacesWithS20Interrupted(_WithS20, races.TestInterruptedOwnership):
    pass


class TestBudgetRacesWithS20Protected(_WithS20, races.TestProtectedAndWait):
    pass


class TestBudgetRacesWithS20Essential(_WithS20, races.TestEssentialRepairRaces):
    pass


class TestBudgetRacesWithS20General(_WithS20, races.TestGeneralFollowupBudgetRaces):
    pass


class TestS20RerunIsNotVacuous(_WithS20, rb._S20Coordinator):
    """The mixin really installs the ledger, and the ledger really decides
    the S06 request the inherited suites exercise."""

    def test_forced_arm_installs_the_ledger_and_routes_s06(self):
        profile = {**rb._BASE, MASTER: "on", rb.S06: "on"}  # S20 left OFF on purpose

        async def scenario(clock):
            return await self.s20_schedule(clock, [rb.REPEAT])
        result = self.run_virtual(scenario, profile)
        self.assertIn(("requested_admitted", "admitted", "s06_repeat"), result["ledger"])

        async def installed(clock):
            agent, *_rest, hooks = await self.coordinator()
            try:
                return agent._m036_repair_ledger
            finally:
                await self.close(hooks)
        self.assertIsNotNone(self.run_virtual(installed, profile))
        self.assertIsNone(self.run_virtual(installed, {**rb._BASE, MASTER: "off", rb.S06: "on"}))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
