"""M036 S21 (PHONE_SPEECH_ADMISSION): the pinned coordinator suites of every
mechanism S21 routes, re-run with S21 ON. No providers.

Every suite below pins its own children (``PHONE_SPEECH_ADMISSION`` is OFF in
its profiles, like every other child it does not name). Here the S20 and S21
readers are replaced by the master reader for the whole test, so every
master-ON arm runs with the shared repair ledger AND the speech admission
installed (S21 is still inert wherever the arm leaves S02 off: the
coordinator's own prerequisite check). The suites' own expectations
therefore pin "S21 ON behaves as today" for the S02 watchdog fallback, S14
tails, S18 yields, S15 invites and goodbyes, S16 reconnects, S04 pre-output
cancels and the silence ladder, whenever no other admitted line holds the
output. The deliberate S21-ON deltas (a legal line is never cut, the ladder
and the S15 re-invite never speak over another admitted line) live in
``test_m036_speech_admission``; none of these suites reaches them.
"""
from __future__ import annotations

import contextlib
import sys
import unittest
from unittest.mock import patch

import phone_m036_bundle
import phone_recovery
import phone_repair_ledger
import phone_speech_admission
from tests import test_call_quality_call2_rca as call2
from tests import test_m036_closing_recovery_wiring as closing_wiring
from tests import test_m036_delivered_qna_close as s15
from tests import test_m036_preoutput_cancel as s04
from tests import test_m036_reconnect as s16
from tests import test_m036_recovery as s02
from tests import test_m036_s15_fixed_reinvite as s15_fixed
from tests import test_m036_speech_yield as s18
from tests import test_m036_streamed_tail_recovery as s14
from tests import test_m036_turn_taking_matrix as ttm


class _Counting(phone_speech_admission.SpeechAdmission):
    """The real admission, counted so the re-run is provably not vacuous."""

    built = 0
    decisions: dict[tuple[str, bool, str], int] = {}

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        _Counting.built += 1

    def admit(self, kind, family, *, exempt=()):
        decision = super().admit(kind, family, exempt=exempt)
        key = (family, decision.admitted, decision.reason)
        _Counting.decisions[key] = _Counting.decisions.get(key, 0) + 1
        return decision


class _WithS21:
    """Mixin: S20 and S21 follow the master for the whole test."""

    def run(self, result=None):
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(
                phone_repair_ledger, "repair_budget_enabled", phone_m036_bundle.master_on))
            stack.enter_context(patch.object(
                phone_speech_admission, "speech_admission_enabled", phone_m036_bundle.master_on))
            stack.enter_context(patch.object(phone_speech_admission, "SpeechAdmission", _Counting))
            return super().run(result)


class _WithS02S21(_WithS21):
    """Mixin for suites that never turn S02 on themselves (the S16 reconnect
    pre-loop and the deterministic terminal close): S02, S20 and S21 are all
    ON for the whole test, whatever the suite's own profile says."""

    def run(self, result=None):
        on = lambda: True  # noqa: E731
        with contextlib.ExitStack() as stack:
            stack.enter_context(patch.object(phone_recovery, "watchdog_speech_pause_enabled", on))
            stack.enter_context(patch.object(phone_repair_ledger, "repair_budget_enabled", on))
            stack.enter_context(patch.object(phone_speech_admission, "speech_admission_enabled", on))
            stack.enter_context(patch.object(phone_speech_admission, "SpeechAdmission", _Counting))
            return super(_WithS21, self).run(result)  # skip _WithS21's master-only patches


_S02_SUITES = (
    s16.TestPreloop, s16.TestRejoinTurns, call2.TestTerminalReplyContentGate,
)

for _suite in _S02_SUITES:
    _name = f"{_suite.__name__}WithS02S21"
    globals()[_name] = type(_name, (_WithS02S21, _suite), {"__module__": __name__})

_SUITES = (
    s02.TestDarkEquivalence, s02.TestRecoveryOn,
    s14.TestCoordinatorDark, s14.TestCoordinatorOn,
    s18.TestCoordinatorYield, s18.TestD7bCoordinator,
    s15.TestInviteDelivery, s15.TestQnaJudgeAndClose, s15.TestGoodbye, s15.TestOffEquivalence,
    s15.TestS06RepeatOverAnUndeliveredInvite, s15.TestReviewFixes,
    s15_fixed.TestTurnReinviteIsFixedCopy, s15_fixed.TestUnheardInviteIsCarriedOnce,
    s15_fixed.TestPresenceCheckInQnaNeverCloses, s15_fixed.TestReinviteGraceStartsAtTheFailedInvite,
    s15_fixed.TestUnheardLogNeedsAnOpenInvite,
    closing_wiring.TestReinviteYieldsToRecoveryOwner, closing_wiring.TestSettleWaitsForTheSharedSlot,
    closing_wiring.TestTailFallbackOverTheInvite,
    s04.TestS04Coordinator, s04.TestS04AfterAConsumedClarification,
    ttm.TestS04ScenariosWithS14On, ttm.TestCancelledReplyThenTailRecord,
    ttm.TestS14ScenariosWithS04Installed,
    s16.TestPreloop, s16.TestRejoinTurns,
)

for _suite in _SUITES:
    _name = f"{_suite.__name__}WithS21"
    globals()[_name] = type(_name, (_WithS21, _suite), {"__module__": __name__})
del _suite, _name


def tearDownModule():  # noqa: N802
    # Evidence only (stderr): how many legs installed the admission and what it decided.
    print(f"\nS21 re-run: admissions built={_Counting.built}", file=sys.stderr)
    for key, count in sorted(_Counting.decisions.items()):
        print(f"  {key}: {count}", file=sys.stderr)


class TestS21RerunIsNotVacuous(_WithS21, s02._RecoveryCase):
    def test_forced_arm_installs_the_admission_and_routes_the_s02_fallback(self):
        import asyncio  # noqa: PLC0415

        async def body(ctx):
            await asyncio.sleep(8)
            adm = ctx.agent._m036_speech_admission
            return None if adm is None else list(adm.decisions)
        profile = {**s02._ON}  # S20 / S21 left OFF in the profile on purpose
        out = self.run_profile(profile, body)
        self.assertEqual(out["result"], [("s02_fallback", True, "admitted")])
        self.assertIsNone(self.run_profile(s02._OFF, body)["result"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
