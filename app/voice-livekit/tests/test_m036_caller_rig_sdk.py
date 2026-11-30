"""M036 responsive caller on the audio rig, with vendor fakes (no audio, no network).

One module per process (r1v venv); CI runs it with ``M036_CALLER_SDK_REQUIRED=1``.
Reuses the S17 rig SDK test's vendor fakes: production AgentSession, phone
Agent, gate and coordinator; fake STT/TTS/LLM only.
"""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

REQUIRED = os.environ.get("M036_CALLER_SDK_REQUIRED") == "1"
try:
    from tests import test_m036_live_rig_sdk as base
    HAVE_SDK = base.agents_llm is not None
except Exception:  # noqa: BLE001
    if REQUIRED:
        raise
    HAVE_SDK = False


@unittest.skipUnless(HAVE_SDK or REQUIRED, "livekit-agents is not installed (bare CI)")
class ResponsiveCallerOnTheRig(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        from tools import m036_live_providers as providers
        self.providers = providers
        self.root = Path(tempfile.mkdtemp(prefix="caller-rig-"))
        self.addCleanup(shutil.rmtree, self.root, True)

    async def run_scenario(self, scenario, *, caller="responsive", seconds_per_char=.012):
        from tools import m036_live_evidence as evidence
        from tools.m036_phone_simulator import network_forbidden
        profile, _ = self.providers.arm_environment(base.ENV, "today", self.providers.production_profile())
        fakes = base.Fakes(seconds_per_char=seconds_per_char)
        with patch.dict(os.environ, profile, clear=False), network_forbidden():
            async with base.agents_utils.http_context.open():
                provider = self.providers.RealProviders(base.ENV, "today", self.root, environment=profile,
                                                        fakes=fakes, caller=caller)
                provider.initialize()
                folder = self.root / f"{scenario.name}-{caller}"
                folder.mkdir()
                try:
                    raw = await asyncio.wait_for(provider.run(scenario, folder, max_seconds=150), 160)
                finally:
                    await provider.aclose()
        metrics, turns = evidence.measure(raw["events"], ended_at=raw["ended_at"], checks=raw["checks"])
        return raw, metrics, fakes

    async def test_clean_call_replays_recorded_lines_and_journals_the_caller(self):
        from tools import m036_live_scenarios as scenarios
        scenario = scenarios.load("clean")[0]
        raw, metrics, fakes = await self.run_scenario(scenario)
        self.assertEqual(raw["errors"], [], [r for r in raw["ownership_trace"] if r["kind"] == "exception"])
        self.assertEqual([b["question_key"] for b in raw["boundaries"]], ["role", "notice"])
        self.assertEqual(raw["checks"]["lost_answers"], 0)
        self.assertEqual(raw["checks"]["wrong_question"], 0)
        caller = raw["caller"]
        self.assertEqual(caller["mode"], "responsive")
        self.assertGreaterEqual(caller["states"].get("recorded", 0), 2)
        oracle = [r for r in raw["ownership_trace"] if r["kind"] == "caller_oracle" and r.get("turn") != "consent"]
        self.assertTrue(oracle and all("line_state" in r for r in oracle))
        self.assertEqual(caller["counters"]["unheard_repairs"], 0)
        # Review M-10: the rig run is audited like a simulator run.
        audit = raw["responsive_audit"]
        self.assertEqual(audit["unheard_question_answered"], 0)
        self.assertNotIn("unjustified_not_needed", audit["failure_codes"])
        self.assertGreaterEqual(audit["fidelity_inputs"]["recorded_in_place_non_gate"], 1)

    async def test_scripted_default_has_no_caller_block(self):
        from tools import m036_live_scenarios as scenarios
        raw, _, _ = await self.run_scenario(scenarios.load("clean")[0], caller="scripted")
        self.assertNotIn("caller", raw)
        self.assertNotIn("responsive_audit", raw)
        oracle = [r for r in raw["ownership_trace"] if r["kind"] == "caller_oracle"]
        self.assertTrue(oracle and all("line_state" not in r for r in oracle))

    async def test_a_generated_answer_is_counted_by_the_unchanged_oracle(self):
        from tools import m036_live_scenarios as scenarios
        # "two_answers"-style: the notice fact is said early; when the bot asks
        # notice the caller must answer it (card quote), and the oracle must
        # find that generated answer in the notice boundary.
        scenario = next(s for s in scenarios.load("invented") if s.name == "callback_midcall")
        raw, metrics, fakes = await self.run_scenario(scenario)
        self.assertEqual(raw["errors"], [], raw["errors"])
        generated = [r for r in raw["ownership_trace"] if r["kind"] == "caller_oracle"
                     and r.get("line_state") == "generated"]
        for row in generated:
            self.assertIn(row["control"], (False, "generated_template"))
        self.assertIn("lost_answers", raw["checks"])


if __name__ == "__main__":
    unittest.main()
