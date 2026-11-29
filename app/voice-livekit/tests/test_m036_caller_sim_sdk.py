"""M036 responsive caller on the REAL livekit-agents 1.6.4 SDK (simulator).

One module per process (r1v venv). CI runs it with
``M036_CALLER_SDK_REQUIRED=1``; a skip is then a failure. Synthetic calls
only; the deterministic fake provider; no network.
"""
from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import patch

_REQUIRED = os.environ.get("M036_CALLER_SDK_REQUIRED") == "1"
SPEED = 20.0


def _real_sdk() -> bool:
    try:
        import livekit.agents as agents  # noqa: PLC0415
        import httpx  # noqa: F401,PLC0415
    except Exception:  # noqa: BLE001
        return False
    return getattr(agents, "__version__", None) == "1.6.4"


def setUpModule():  # noqa: N802
    if not _real_sdk():
        if _REQUIRED:
            raise RuntimeError("M036_CALLER_SDK_REQUIRED=1 but livekit-agents 1.6.4 is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


def _env(arm="off"):
    from tools import m036_phone_simulator as sim
    return sim.profile_environment(arm)


def _call():
    from tools import m036_simulator_scenarios as bank
    return bank.fixture(bank.Scenario("caller-sdk", (("q1", bank.A1, False), ("q2", bank.A2, False))))


class TestResponsiveCallerSdk(unittest.TestCase):
    def run_call(self, *, arm="off", max_wall_sec=600.0, **kwargs):
        from tools import m036_simulator_session as session
        with patch.dict(os.environ, _env(arm), clear=True):
            return asyncio.run(session.run_call(_call(), variant=arm, seed=17, speed=SPEED, max_wall_sec=max_wall_sec,
                                                **kwargs))

    def card(self):
        from tools import m036_caller_persona as persona
        return persona.deterministic_card(_call())

    def test_default_branch_builds_the_recorded_script_exactly_and_adds_no_keys(self):
        from tools import m036_simulator_session as session
        made = []
        real = session.CandidateScript

        class Spy(real):
            def __init__(self, call, *, model=None, rng=None):
                made.append({"model": model, "rng": type(rng).__name__})
                super().__init__(call, model=model, rng=rng)

        with patch.object(session, "CandidateScript", Spy):
            result = self.run_call()
        self.assertEqual(made, [{"model": None, "rng": "Random"}])
        self.assertNotIn("caller", result)
        self.assertNotIn("responsive_audit", result)
        self.assertEqual(result["outcome"], "completed", result.get("error"))

    def test_responsive_off_replays_every_recorded_line(self):
        result = self.run_call(caller="responsive", caller_card=self.card())
        self.assertEqual(result["outcome"], "completed", result.get("error"))
        audit = result["responsive_audit"]
        self.assertEqual(audit["fidelity_inputs"]["F_source"], 1.0, audit)
        self.assertEqual(audit["failure_codes"], [], audit)
        self.assertEqual(audit["unheard_question_answered"], 0)
        self.assertTrue(result["audit"]["evidence_complete"], result["audit"])
        self.assertEqual(result["caller"]["requests"], 0)

    def test_stalled_audio_is_never_answered(self):
        result = self.run_call(caller="responsive", caller_card=self.card(), failure="stalled_output",
                               max_wall_sec=300.0)
        audit = result["responsive_audit"]
        self.assertEqual(audit["unheard_question_answered"], 0, audit)
        self.assertGreaterEqual(result["caller"]["counters"]["unheard_repairs"], 1, result["caller"]["journal"])

    def test_tts_error_question_is_repaired_not_answered(self):
        result = self.run_call(caller="responsive", caller_card=self.card(), failure="tts_error")
        self.assertEqual(result["responsive_audit"]["unheard_question_answered"], 0)

    def test_every_candidate_facing_constant_is_mapped(self):
        import phone
        from tools import m036_caller_validity as val
        self.assertEqual(val.unmapped_fixed_copy(phone), [])


if __name__ == "__main__":
    unittest.main()
