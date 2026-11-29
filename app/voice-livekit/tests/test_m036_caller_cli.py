"""M036 responsive caller: simulator wiring and the card CLI. Synthetic data only.

The parent-side checks are bare Python. The card ``build`` checks need httpx
(the r1v venv); they skip without it unless ``M036_CALLER_SDK_REQUIRED=1``.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import m036_caller_cards as cards
from tools import m036_phone_simulator as sim
from tests.test_m036_phone_simulator import write_corpus

FLAGS = ("PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION")
SECRET = "sk-m036-caller-test-secret-0123456789"


def _httpx():
    try:
        import httpx  # noqa: F401,PLC0415
        return True
    except Exception:  # noqa: BLE001
        if os.environ.get("M036_CALLER_SDK_REQUIRED") == "1":
            raise
        return False


def _persona_dir(root: Path, manifest_sha: str) -> Path:
    persona = root / "personas"
    (persona / "cards").mkdir(parents=True)
    (persona / "manifest.json").write_text(json.dumps({"corpus_manifest_sha256": manifest_sha}), encoding="utf-8")
    return persona


class TestSimulatorWiring(unittest.TestCase):
    def main(self, root, *extra, run=None):
        with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}), \
                patch.object(subprocess, "run", run or (lambda *a, **k: subprocess.CompletedProcess([], 1))), \
                patch.object(sim, "_tree_commit", return_value="f" * 40):
            return sim.main(["--mode", "deterministic", "--source-dir", str(root / "sources"), "--out",
                             str(root / "out"), "--variants", "off,on", "--seeds", "17", "--limit-calls", "2", *extra])

    def setup_corpus(self, temp):
        root = Path(temp)
        (root / "sources").mkdir()
        write_corpus(root / "sources")
        manifest = sim.source_manifest(sim.load_corpus(root / "sources"))
        return root, manifest

    def test_responsive_needs_a_persona_dir_outside_the_repository(self):
        with tempfile.TemporaryDirectory() as temp:
            root, manifest = self.setup_corpus(temp)
            self.assertEqual(self.main(root, "--caller", "responsive"), 2)
            inside = sim.VOICE_ROOT / "tools"
            self.assertEqual(self.main(root, "--caller", "responsive", "--persona-dir", str(inside)), 2)
            self.assertEqual(self.main(root, "--persona-dir", str(root)), 2)  # caller option without responsive
            self.assertFalse((root / "out").exists())

    def test_persona_set_from_another_corpus_is_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            root, manifest = self.setup_corpus(temp)
            persona = _persona_dir(root, "0" * 64)
            self.assertEqual(self.main(root, "--caller", "responsive", "--persona-dir", str(persona)), 2)

    def test_responsive_units_carry_the_caller_and_a_new_run_id(self):
        with tempfile.TemporaryDirectory() as temp:
            root, manifest = self.setup_corpus(temp)
            persona = _persona_dir(root, manifest["sha256"])
            self.main(root, "--caller", "responsive", "--persona-dir", str(persona))
            units = [json.loads(p.read_text(encoding="utf-8")) for p in (root / "out" / "units").glob("*.json")]
            self.assertEqual(len(units), 4)
            for unit in units:
                self.assertEqual(unit["caller"]["config"]["mode"], "responsive")
                self.assertEqual(unit["caller"]["config"]["judge"], "off")  # deterministic forces off
                plain = {k: v for k, v in unit.items() if k not in {"caller", "run_id", "candidate_model",
                                                                    "negative_control"}}
                self.assertNotEqual(sim.run_id_for(plain), unit["run_id"])
            projection = json.loads((root / "out" / "projection.json").read_text(encoding="utf-8"))
            self.assertEqual(projection["caller"]["units"], 4)
            self.assertNotIn(str(root), json.dumps(projection["caller"]["config"]))

    def test_run_identity_ignores_private_paths(self):
        a = {"kind": "call", "source_id": "s", "arm": "off", "seed": 17, "mode": "deterministic",
             "caller": {"config": {"mode": "responsive"}, "persona_dir": "/x", "cache_dir": "/y"}}
        b = dict(a, caller={"config": {"mode": "responsive"}, "persona_dir": "/z", "cache_dir": "/w"})
        self.assertEqual(sim.run_id_for(a), sim.run_id_for(b))

    def test_baseline_with_another_caller_is_refused(self):
        with tempfile.TemporaryDirectory() as temp:
            base = Path(temp) / "baseline"
            base.mkdir()
            (base / "manifest.json").write_text(json.dumps({"sha256": "m"}), encoding="utf-8")
            (base / "caps.json").write_text(json.dumps({"call_cap": 5, "run_cap": 9}), encoding="utf-8")
            (base / "projection.json").write_text(json.dumps({"mode": "provider", "speed": 1.0}), encoding="utf-8")
            sim.open_baseline(str(base), manifest={"sha256": "m"}, speed=1.0)  # recorded on recorded: fine
            with self.assertRaises(sim.CorpusError):
                sim.open_baseline(str(base), manifest={"sha256": "m"}, speed=1.0,
                                  caller={"config": {"mode": "responsive"}})

    def test_responsive_failure_codes_join_the_strict_gate(self):
        row = {"variant": "on", "outcome": "completed", "audit": {},
               "responsive_audit": {"failure_codes": ["bot_reask_after_answer"]}}
        self.assertEqual(sim._failure_codes(row), {"bot_reask_after_answer"})
        self.assertEqual(sim._failure_codes({"outcome": "completed", "audit": {}}), set())

    def test_caller_report_fidelity_gate(self):
        def result(arm, played, non_gate, tier="high"):
            return {"variant": arm, "seed": 17, "source_id": "s", "caller": {"symptoms": {}, "counters": {}},
                    "responsive_audit": {"line_states": {"recorded": played, "generated": 1},
                                         "fidelity_inputs": {"non_gate_source_turns": non_gate,
                                                             "recorded_played_non_gate": played},
                                         "confidence": tier, "failure_codes": []}}
        report = sim.caller_report([result("off", 9, 10), result("on", 5, 10, "invalid")], mode="deterministic")
        self.assertEqual(report["fidelity"]["status"], "FAIL")
        self.assertEqual(len(report["invalid_runs"]), 1)
        self.assertEqual(sim.caller_report([result("off", 19, 20)], mode="deterministic")["fidelity"]["status"],
                         "PASS")


class _FakeProvider:
    """OpenAI-compatible fake: scripted contents, one per request."""

    def __init__(self, contents):
        import httpx
        self.contents = list(contents)
        self.bodies = []
        provider = self

        class T(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                provider.bodies.append(json.loads(request.content))
                content = provider.contents.pop(0) if provider.contents else "{}"
                return httpx.Response(200, json={"choices": [{"message": {"content": content}}],
                                                 "usage": {"prompt_tokens": 10, "completion_tokens": 5}})
        self.transport = T()


@unittest.skipUnless(_httpx(), "httpx not installed (bare-python step)")
class TestCardBuild(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        (self.root / "sources").mkdir()
        write_corpus(self.root / "sources")
        self.calls = sim.load_corpus(self.root / "sources")
        self.call = self.calls[0]
        (self.root / "sim.env").write_text(f"PHONE_LLM_API_KEY={SECRET}\n", encoding="utf-8")

    def tearDown(self):
        self.temp.cleanup()

    def args(self, **kw):
        import argparse
        base = {"source_dir": str(self.root / "sources"), "persona_dir": str(self.root / "personas"),
                "env_file": str(self.root / "sim.env"), "max_requests": 10, "concurrency": 1,
                "call_ids": self.call.source_id, "card_model": None}
        base.update(kw)
        return argparse.Namespace(**base)

    def good_card(self):
        fact = next(f for f in self.call.facts if "Thirty" in f.text)
        return json.dumps({"facts": [{"id": "F1", "slot": "notice_period", "value": "Thirty days",
                                      "evidence": [{"turn": fact.turn_id, "quote": "Thirty days"}]}],
                           "answers": {}, "asked": [], "consent": {"value": "absent", "evidence": []}})

    def test_build_verifies_writes_privately_and_never_leaks_the_key(self):
        fake = _FakeProvider([self.good_card()])
        self.assertEqual(cards.build(self.args(), transport=fake.transport), 0)
        card = json.loads((self.root / "personas" / "cards" / f"{self.call.source_id}.json").read_text("utf-8"))
        self.assertEqual([f["key"] for f in card["facts"]], ["notice"])
        self.assertEqual(card["extraction"]["status"], "ok")
        for path in (self.root / "personas").rglob("*.json"):
            self.assertNotIn(SECRET, path.read_text(encoding="utf-8"))
        self.assertEqual(fake.bodies[0]["temperature"], 0)
        self.assertEqual(fake.bodies[0]["response_format"], {"type": "json_object"})
        # Resume: a built card is never requested again.
        again = _FakeProvider([])
        self.assertEqual(cards.build(self.args(), transport=again.transport), 0)
        self.assertEqual(again.bodies, [])

    def test_truncated_json_gets_one_retry_then_a_deterministic_card(self):
        fake = _FakeProvider(['{"facts": [', '{"facts": ['])
        cards.build(self.args(), transport=fake.transport)
        self.assertEqual(len(fake.bodies), 2)
        self.assertGreater(fake.bodies[1]["max_tokens"], fake.bodies[0]["max_tokens"])
        card = json.loads((self.root / "personas" / "cards" / f"{self.call.source_id}.json").read_text("utf-8"))
        self.assertEqual(card["extraction"]["status"], "deterministic_only")
        self.assertEqual(card["facts"], [])

    def test_budget_and_repository_refusals(self):
        self.assertEqual(cards.main(["build", "--source-dir", str(self.root / "sources"), "--persona-dir",
                                     str(sim.VOICE_ROOT / "tools" / "x"), "--env-file", str(self.root / "sim.env")]), 2)
        self.assertEqual(cards.main(["build", "--source-dir", str(self.root / "sources"), "--persona-dir",
                                     str(self.root / "p"), "--env-file", str(self.root / "sim.env"),
                                     "--max-requests", "999"]), 2)
        self.assertEqual(cards.main(["build", "--source-dir", str(self.root / "sources"), "--persona-dir",
                                     str(self.root / "p"), "--env-file", str(self.root / "sim.env"),
                                     "--max-requests", "3"]), 2)  # 115 calls cannot fit 3 requests


if __name__ == "__main__":
    unittest.main()
