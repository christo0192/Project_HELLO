"""Synthetic, network-free checks of later S12 qualification adapters."""
import copy
import os
import unittest
from unittest.mock import patch

from tools import m036_simulator_evidence as evidence


MESSAGES = [{"role": "system", "content": "Production system bytes.\n"},
            {"role": "assistant", "content": "What is your notice period?"},
            {"role": "user", "content": "Thirty days. Correction: fifteen."},
            {"role": "developer", "content": "Production objective bytes.\n"}]
SETTINGS = {"provider": "synthetic-capture", "model": "synthetic-speaker", "temperature": .6,
            "reasoning_effort": "none", "endpoint_sha256": "a" * 64}


def turn(index=0):
    return {"source_id": "synthetic-call", "turn_id": index, "eligible": True,
            "prompts": {"off": copy.deepcopy(MESSAGES), "on": copy.deepcopy(MESSAGES)},
            "settings": {"off": dict(SETTINGS), "on": dict(SETTINGS)}}


class StubInference:
    """Explicit stub, never a production-model simulation claim."""
    def __init__(self, identity="synthetic-interviewer", reply=None, fail=False):
        self.identity, self.reply, self.fail = identity, reply, fail
        self.requests = []

    async def infer(self, request):
        self.requests.append(copy.deepcopy(request))
        if self.fail:
            raise RuntimeError("injected inference failure")
        if self.reply is not None:
            return copy.deepcopy(self.reply)
        return {"text": "Synthetic generated line.", "usage": {"input_tokens": 7, "output_tokens": 4}}


class TestBudgetAndTeacherForcing(unittest.IsolatedAsyncioTestCase):
    async def test_two_draws_per_arm_keep_exact_prompts_settings_and_reproducible_order(self):
        original = [turn(0), turn(1)]
        runs = []
        for profile in ({"PHONE_M036_BUNDLE": "off", "PHONE_M036_SIMULATION": "off"},
                        {"PHONE_M036_BUNDLE": "off", "PHONE_M036_SIMULATION": "on"},
                        {"PHONE_M036_BUNDLE": "on", "PHONE_M036_SIMULATION": "on"}):
            adapter = StubInference()
            budget = evidence.RequestBudget(8)
            with patch.dict(os.environ, profile):
                results = await evidence.teacher_forced(original, adapter, budget, seed=17, scrubbed=True)
            self.assertEqual(budget.used, 8)
            self.assertEqual(len(results), 8)
            self.assertEqual({(r["turn_id"], r["arm"], r["draw"]) for r in results},
                             {(t, arm, draw) for t in (0, 1) for arm in ("off", "on") for draw in (0, 1)})
            for request, result in zip(adapter.requests, results):
                self.assertEqual(request["messages"], MESSAGES)
                self.assertEqual(request["settings"], SETTINGS)
                self.assertEqual(result["prompt_sha256"], evidence.fingerprint(MESSAGES))
                self.assertEqual(result["settings_sha256"], evidence.fingerprint(SETTINGS))
                self.assertEqual(result["layer"], "teacher_forced_wording_only")
            runs.append(results)
        self.assertEqual(runs[0], runs[1])
        self.assertEqual(runs[0], runs[2])
        self.assertEqual(original, [turn(0), turn(1)])

    async def test_scrubbing_budget_and_all_prompt_validation_precede_any_request(self):
        bad = turn(1)
        bad["prompts"]["on"] = [{"role": "user", "content": "Insufficient prompt."}]
        for inputs, limit, scrubbed in (([turn()], 4, False), ([turn()], 3, True),
                                        ([turn(), bad], 8, True), ([], 8, True),
                                        ([turn(), turn()], 8, True)):
            adapter = StubInference()
            budget = evidence.RequestBudget(limit)
            with self.subTest(limit=limit, scrubbed=scrubbed), self.assertRaises(evidence.EvidenceError):
                await evidence.teacher_forced(inputs, adapter, budget, seed=17, scrubbed=scrubbed)
            self.assertEqual(adapter.requests, [])
            self.assertEqual(budget.used, 0)

    async def test_failure_is_charged_without_retry_or_silent_exclusion(self):
        adapter = StubInference(fail=True)
        budget = evidence.RequestBudget(4)
        with self.assertRaisesRegex(RuntimeError, "injected"):
            await evidence.teacher_forced([turn()], adapter, budget, seed=17, scrubbed=True)
        self.assertEqual(len(adapter.requests), 1)
        self.assertEqual(budget.used, 1)

    async def test_missing_speaker_settings_and_secret_fields_are_rejected(self):
        for mutation in (None, {**SETTINGS, "api_key": "synthetic-secret"}, {**SETTINGS, "temperature": 0}):
            item = turn()
            item["settings"]["on"] = mutation
            adapter = StubInference()
            with self.subTest(mutation=mutation), self.assertRaises(evidence.EvidenceError):
                await evidence.teacher_forced([item], adapter, evidence.RequestBudget(4), seed=17, scrubbed=True)
            self.assertEqual(adapter.requests, [])

    async def test_ineligible_turns_require_explicit_reasons(self):
        excluded = {"source_id": "synthetic-call", "turn_id": 1, "eligible": False}
        with self.assertRaises(evidence.EvidenceError):
            await evidence.teacher_forced([turn(), excluded], StubInference(), evidence.RequestBudget(4),
                                          seed=17, scrubbed=True)
        excluded["exclusion_reason"] = "No observed candidate final."
        results = await evidence.teacher_forced([turn(), excluded], StubInference(), evidence.RequestBudget(4),
                                               seed=17, scrubbed=True)
        self.assertEqual(len(results), 4)


def pair():
    return {"source_id": "synthetic-call", "references": [
        {"id": "fact-1", "kind": "source_candidate", "text": "Candidate corrected notice to fifteen days."},
        {"id": "limit-1", "kind": "evidence_limit", "text": "No verified pay ceiling or start date is available."}], "off": [
        {"speaker": "bot", "text": "Before question.", "model": "PRIVATE_MODEL", "verdict": "PRIVATE_VERDICT"},
        {"speaker": "candidate", "text": "Fifteen days."}], "on": [
        {"speaker": "bot", "text": "After question.", "arm": "PRIVATE_ARM"},
        {"speaker": "candidate", "text": "Fifteen days."}]}


def judgment():
    return {"scores": {label: {name: 3 for name in evidence.DIMENSIONS} for label in ("A", "B")},
            "errors": [{"arm": "A", "turn": 0, "reason": "Synthetic source-cited error.", "critical": False,
                        "dimension": "opening", "reference_ids": []}]}


class TestBlindJudgesAndScoring(unittest.IsolatedAsyncioTestCase):
    async def test_independent_judges_swap_order_without_arm_model_or_verdict_metadata(self):
        judges = (StubInference("judge-one", judgment()), StubInference("judge-two", judgment()))
        budget = evidence.RequestBudget(2)
        result = await evidence.blind_pair(pair(), judges, budget, seed=17, scrubbed=True)
        self.assertEqual(budget.used, 2)
        first, second = [judge.requests[0]["transcripts"] for judge in judges]
        self.assertEqual(first["A"], second["B"])
        self.assertEqual(first["B"], second["A"])
        for judge in judges:
            self.assertNotIn("PRIVATE_", str(judge.requests))
            self.assertNotIn("off", judge.requests[0]["transcripts"])
            self.assertNotIn("on", judge.requests[0]["transcripts"])
            self.assertEqual(judge.requests[0]["reference_evidence"], pair()["references"])
        self.assertTrue(result["human_adjudication_required"])
        self.assertFalse(result["release_authorized"])

    async def test_factual_errors_need_reference_citations_and_reference_packet_is_mandatory(self):
        value = judgment()
        value["errors"][0]["dimension"] = "factual_claims"
        for refs in ([], ["invented-reference"]):
            value["errors"][0]["reference_ids"] = refs
            with self.subTest(refs=refs), self.assertRaises(evidence.EvidenceError):
                await evidence.blind_pair(pair(), (StubInference("one", value), StubInference("two", judgment())),
                                          evidence.RequestBudget(2), seed=17, scrubbed=True)
        value["errors"][0]["reference_ids"] = ["fact-1"]
        result = await evidence.blind_pair(pair(), (StubInference("one", value), StubInference("two", judgment())),
                                           evidence.RequestBudget(2), seed=17, scrubbed=True)
        self.assertEqual(result["passes"][0]["result"]["errors"][0]["reference_ids"], ["fact-1"])
        for refs in (None, [], [{"id": "fact", "kind": "verdict", "text": "Do not expose."}]):
            item = pair()
            item["references"] = refs
            judges = (StubInference("one", value), StubInference("two", judgment()))
            with self.subTest(refs=refs), self.assertRaises(evidence.EvidenceError):
                await evidence.blind_pair(item, judges, evidence.RequestBudget(2), seed=17, scrubbed=True)
            self.assertTrue(all(not judge.requests for judge in judges))

    async def test_duplicate_judge_identity_and_insufficient_budget_fail_before_requests(self):
        for names, limit in ((["same", "same"], 2), (["one", "two"], 1)):
            judges = tuple(StubInference(name, judgment()) for name in names)
            with self.assertRaises(evidence.EvidenceError):
                await evidence.blind_pair(pair(), judges, evidence.RequestBudget(limit), seed=17, scrubbed=True)
            self.assertTrue(all(not judge.requests for judge in judges))

    async def test_invalid_or_missing_judge_scores_and_uncited_errors_fail(self):
        bad_values = [judgment() for _ in range(4)]
        bad_values[0]["scores"]["B"]["opening"] = float("nan")
        del bad_values[1]["scores"]["A"]["closing"]
        bad_values[2]["errors"][0]["turn"] = 100
        del bad_values[3]["errors"]
        for value in bad_values:
            with self.subTest(value=value), self.assertRaises(evidence.EvidenceError):
                await evidence.blind_pair(pair(), (StubInference("one", value), StubInference("two", judgment())),
                                          evidence.RequestBudget(2), seed=17, scrubbed=True)

    async def test_historical_and_simulated_both_arms_score_through_both_builders(self):
        class Scorer(StubInference):
            async def infer(self, request):
                self.requests.append(copy.deepcopy(request))
                return {"builder": request["builder"], "writes": 0, "prompt_sha256": "a" * 64,
                        "score": {"decision": "synthetic-only"}}
        items = [{"source_id": "synthetic-call", "origin": origin, "arm": arm, "seed": 17,
                  "transcript": pair()[arm]} for origin in ("historical", "simulated") for arm in ("off", "on")]
        scorer, budget = Scorer(), evidence.RequestBudget(8)
        results = await evidence.score_nonwriting(items, scorer, budget, scrubbed=True)
        self.assertEqual(len(results), 8)
        self.assertEqual(budget.used, 8)
        self.assertEqual({r["builder"] for r in results}, {"buildScorecardPrompt", "buildResumeIntegrityPrompt"})
        self.assertEqual({r["origin"] for r in results}, {"historical", "simulated"})
        self.assertNotIn("PRIVATE_", str(scorer.requests))

    async def test_scorer_cannot_claim_write_or_missing_production_builder_provenance(self):
        item = {"source_id": "synthetic-call", "origin": "historical", "arm": "off", "seed": 17,
                "transcript": pair()["off"]}
        for value in ({"builder": "buildScorecardPrompt", "writes": 1, "prompt_sha256": "a" * 64},
                      {"builder": "wrong", "writes": 0, "prompt_sha256": "a" * 64}, {}):
            with self.subTest(value=value), self.assertRaises(evidence.EvidenceError):
                await evidence.score_nonwriting([item], StubInference(reply=value),
                                                 evidence.RequestBudget(2), scrubbed=True)


class TestCallClusterBootstrap(unittest.TestCase):
    def test_missing_and_single_call_denominators_are_insufficient(self):
        for rows in ([], [{"source_id": "one", "before": 2, "after": 4}] * 20):
            result = evidence.paired_cluster_interval(rows, seed=17)
            self.assertEqual(result["status"], "INSUFFICIENT")
            self.assertIsNone(result["lower95"])

    def test_clusters_calls_instead_of_weighting_talkative_call_more(self):
        rows = ([{"source_id": "one", "before": 2, "after": 3}] * 100
                + [{"source_id": "two", "before": 3, "after": 2}])
        result = evidence.paired_cluster_interval(rows, seed=17)
        self.assertEqual(result["calls"], 2)
        self.assertEqual(result["observations"], 101)
        self.assertEqual(result["mean_delta"], 0)
        self.assertEqual(result, evidence.paired_cluster_interval(list(reversed(rows)), seed=17))
        self.assertEqual(result["lower95"], -1)
        self.assertEqual(result["upper95"], 1)

    def test_nonfinite_or_unpaired_values_never_yield_measurement(self):
        for row in ({"source_id": "one", "before": 1},
                    {"source_id": "one", "before": 1, "after": float("inf")},
                    {"source_id": "one", "before": True, "after": 2}):
            with self.subTest(row=row), self.assertRaises(evidence.EvidenceError):
                evidence.paired_cluster_interval([row], seed=17)


if __name__ == "__main__":
    unittest.main()
