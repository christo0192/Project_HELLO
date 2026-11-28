"""Synthetic challenge labels, dispatch, coverage missingness and cleanup."""
import unittest

from tools import m036_phone_simulator as sim
from tools import m036_simulator_scenarios as bank


class TestScenarioDefinitions(unittest.TestCase):
    def test_all_24_required_labels_have_independent_synthetic_evidence_and_limits(self):
        self.assertEqual(len(bank.SCENARIOS), 24)
        self.assertEqual({row.name for row in bank.SCENARIOS}, set(sim.ADVERSARIAL_SCENARIOS))
        self.assertEqual(len({row.name for row in bank.SCENARIOS}), 24)
        for row in bank.SCENARIOS:
            fixture = bank.fixture(row)
            self.assertTrue(fixture.source_id.startswith("synthetic-s12-"))
            self.assertEqual(fixture.limitations[-1], row.missing)
            self.assertTrue(row.missing)
            self.assertTrue(fixture.questions)
            self.assertNotIn("assessment", str(fixture))
        garble = bank.fixture(next(s for s in bank.SCENARIOS if s.name == "garbled_numbers"))
        self.assertEqual(garble.facts[0].text, "I managed thir uh teen fif accounts.")
        corrected = bank.fixture(next(s for s in bank.SCENARIOS if s.name == "real_correction"))
        self.assertIn("six years", corrected.facts[0].text)
        self.assertIn("five years", corrected.facts[1].text)


class TestScenarioDispatch(unittest.IsolatedAsyncioTestCase):
    async def test_two_arms_two_seeds_no_missing_labels_and_no_silent_fake_injections(self):
        observed = []

        async def runner(call, **kwargs):
            observed.append((call.source_id, kwargs))
            return {"live_tasks": 0, "api_violations": [], "failure_type": None,
                    "natural_cleanup": True, "cleanup_cancelled_tasks": 0}

        rows = []
        for seed in (17, 29):
            for arm in ("off", "on"):
                rows.extend(await bank.run_bank(variant=arm, seed=seed, runner=runner))
        self.assertEqual(len(rows), 96)
        self.assertEqual(len({row["run_id"] for row in rows}), 96)
        self.assertEqual(len(observed), 84)
        self.assertEqual(sum(not row["executed"] for row in rows), 12)
        for name in sim.ADVERSARIAL_SCENARIOS:
            self.assertEqual(len([row for row in rows if row["scenario"] == name]), 4)
        for row in rows:
            self.assertEqual(row["status"], "INSUFFICIENT")
            self.assertEqual(row["provenance"], "synthetic_challenge")
            if row["mechanism"] == "unavailable":
                self.assertFalse(row["executed"])
                self.assertIsNone(row["result"])
                self.assertIsNone(row["cleanup_checks"])
            else:
                self.assertTrue(all(row["cleanup_checks"].values()))
        again = await bank.run_bank(variant="off", seed=17, runner=runner)
        self.assertEqual(rows[:24], again)

    async def test_failure_is_retained_and_is_not_relabelled_as_success(self):
        async def runner(call, **kwargs):
            return {"live_tasks": 1, "api_violations": ["synthetic-forbidden-write"], "failure_type": "SyntheticError",
                    "natural_cleanup": False, "cleanup_cancelled_tasks": 1}
        rows = await bank.run_bank(variant="off", seed=17, runner=runner)
        for row in rows:
            self.assertEqual(row["status"], "INSUFFICIENT")
            if row["executed"]:
                self.assertFalse(any(row["cleanup_checks"].values()))
                self.assertEqual(row["result"]["failure_type"], "SyntheticError")

    async def test_emergency_cleanup_cannot_hide_a_leak_behind_zero_remaining_tasks(self):
        async def runner(call, **kwargs):
            return {"live_tasks": 0, "api_violations": [], "failure_type": None,
                    "natural_cleanup": False, "cleanup_cancelled_tasks": 2}
        rows = await bank.run_bank(variant="off", seed=17, runner=runner)
        for row in rows:
            if row["executed"]:
                self.assertTrue(row["cleanup_checks"]["no_live_tasks"])
                self.assertFalse(row["cleanup_checks"]["natural_cleanup"])
                self.assertFalse(row["cleanup_checks"]["no_emergency_cancellations"])
                self.assertFalse(all(row["cleanup_checks"].values()))

    async def test_real_coordinator_exercises_all_available_challenges_both_arms_twice(self):
        summaries = []
        for seed in (17, 29):
            for arm in ("off", "on"):
                rows = await bank.run_bank(variant=arm, seed=seed)
                self.assertEqual(len(rows), 24)
                self.assertEqual(sum(row["executed"] for row in rows), 21)
                normalized = []
                for row in rows:
                    if not row["executed"]:
                        continue
                    result = row["result"]
                    with self.subTest(scenario=row["scenario"], seed=seed, arm=arm):
                        self.assertEqual(result["live_tasks"], 0)
                        self.assertEqual(result["cleanup_cancelled_tasks"], 0)
                        self.assertIsNone(result["failure_type"], result["failure_site"])
                        self.assertEqual(result["api_violations"], [])
                        self.assertTrue(all(row["cleanup_checks"].values()))
                        if row["scenario"] in {"empty_generation", "stalled_tts_output"}:
                            self.assertFalse(result["goodbye_delivered"])
                            self.assertFalse(result["full_session"])
                        if row["scenario"] == "garbled_numbers":
                            self.assertIn("thir uh teen fif", str(result["trace"]))
                        self.assertEqual(row["status"], "INSUFFICIENT")
                    normalized.append((row["scenario"], result["outcome"], result["cursor"],
                                       result["cas_count"], result["goodbye_delivered"], result["facts"]))
                summaries.append(sorted(normalized))
        self.assertEqual(summaries[0], summaries[1])
        self.assertEqual(summaries[2], summaries[3])


if __name__ == "__main__":
    unittest.main()
