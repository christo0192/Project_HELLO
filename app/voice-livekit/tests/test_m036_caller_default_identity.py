"""M036 responsive caller, step S0: the DEFAULT (recorded) caller is unchanged.

Characterization written before any responsive-caller edit. The golden
digests were computed on the base tree (bundle head e0397946) by this same
code; a mismatch means the default replay changed, which is a STOP condition
of the responsive-caller design (challenge M9). Bare Python; synthetic data.
"""
from __future__ import annotations

import ast
import asyncio
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tools import m036_phone_simulator as sim
from tools import m036_simulator_audit as audit_mod
from tools.m036_simulator_session import CandidateScript

VOICE = Path(__file__).resolve().parents[1]
FLAGS = ("PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION")

#: sha256 of the portable AST form (`_canonical`) of each default-path
#: class/function. The first three were computed from the e0397946 sources
#: (git show) and equal the bundle's; the same digests come out on Python 3.12
#: and 3.15 (an `ast.dump` digest differed between the laptop and CI).
GOLDEN_SOURCE = {
    "CandidateScript": "b2de336a8cd8e30cbc1f7894746ce7ae647ff504311aac33af45ad4754a18304",
    "EvidenceCandidateModel": "54496794afadc5744641e4075f869450e1bc2a2d2dc250d69a2390d00c68c16e",
    "numbers_supported": "f573877131f9e9817bd1a58381f7adf43886a7fe84c9e69b591d9e23c330310e",
    # Integration 4c: re-pinned to the bundle's audit_call (S22 135369e2 made it read the
    # carried-word provenance marker); the caller branch does not touch m036_simulator_audit.py.
    "audit_call": "27054a1114967e12d3eb8e1f9dadc4f44d452e13df4b8590ce29a26ea34398ee",
}
GOLDEN_SCRIPT_ROWS = "94f1136468c00c1bbcfb44a6d3842f7ff350b6ead51b8e11029249fcb4078a3c"
GOLDEN_UNITS = "adf0052690b611af49c6db3db829d002440b577bfac342d20c19342b9bc1d5f5"
GOLDEN_PROJECTION_KEYS = ["arms", "baseline", "baseline_only", "concurrency", "effective_settings",
                          "evaluation_pairs", "evaluation_requests", "ignored_env_file_names", "isolation_arms",
                          "manifest_sha256", "mode", "per_session_cap", "projected_model_requests",
                          "run_request_cap", "seeds", "selected_calls", "self_check_requests", "source_count",
                          "speed", "tree_commit", "units"]


def _canonical(value):
    """A Python-version-independent form of an AST: every field of every node,
    always (``ast.dump`` drops empty and None fields differently across
    versions, e.g. 3.13+ omits empty lists, so its text is not portable)."""
    if isinstance(value, ast.AST):
        return [type(value).__name__,
                [[field, _canonical(getattr(value, field, None))] for field in value._fields]]
    if isinstance(value, list):
        return [_canonical(item) for item in value]
    return [type(value).__name__, repr(value)]


def _node_digest(path: Path, name: str) -> str:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name:
            text = json.dumps(_canonical(node), separators=(",", ":"))
            return hashlib.sha256(text.encode()).hexdigest()
    raise AssertionError(f"{name} not found")


def source_digests() -> dict:
    session = VOICE / "tools" / "m036_simulator_session.py"
    audit = VOICE / "tools" / "m036_simulator_audit.py"
    return {"CandidateScript": _node_digest(session, "CandidateScript"),
            "EvidenceCandidateModel": _node_digest(session, "EvidenceCandidateModel"),
            "numbers_supported": _node_digest(session, "numbers_supported"),
            "audit_call": _node_digest(audit, "audit_call")}


def _call():
    value = {
        "session_id": "00000000-0000-4000-8000-00000000c0de", "started_ist": "2026-11-01 10:00",
        "plan": {"question_count": 3, "questions": [
            {"key": "q1", "text": "Tell me about your recent role.", "mandatory": True},
            {"key": "q2", "text": "What is your notice period?", "mandatory": True},
            {"key": "q3", "text": "What is your expected CTC?", "mandatory": True}]},
        "progress": [],
        "turns": [
            {"i": 0, "speaker": "bot", "gate": True, "text": "This call is recorded. Is it okay to continue?"},
            {"i": 1, "speaker": "candidate", "gate": True, "text": "Yes okay."},
            {"i": 2, "speaker": "bot", "gate": False, "text": "Tell me about your recent role. [interrupted question]"},
            {"i": 3, "speaker": "candidate", "gate": False, "text": "I sold courses for three years."},
            {"i": 4, "speaker": "candidate", "gate": False, "text": "Mostly to parents."},
            {"i": 5, "speaker": "bot", "gate": False, "text": "What is your notice period?"},
            {"i": 6, "speaker": "candidate", "gate": False, "text": "Thirty days."},
            {"i": 7, "speaker": "bot", "gate": False, "text": "What is your expected CTC?"},
            {"i": 8, "speaker": "candidate", "gate": False, "text": "Six lakhs."},
            {"i": 9, "speaker": "bot", "gate": False, "text": "Any questions for me?"},
            {"i": 10, "speaker": "candidate", "gate": False, "text": "What are the timings?"}],
    }
    return sim.parse_source(value, "0" * 64)


class _FakeModel:
    def __init__(self, actions):
        self.actions = list(actions)

    async def decide(self, call, *, bot_line, next_fact, current_key):
        action = self.actions.pop(0) if self.actions else "decline"
        if action == "evidence":
            return {"action": "evidence", "text": next_fact.text if next_fact else "x",
                    "source_turn_ids": [next_fact.turn_id] if next_fact else [3], "model": "ok"}
        return {"action": action, "model": "ok"}


def script_rows() -> list:
    async def go(model):
        call = _call()
        script = CandidateScript(call, model=model)
        steps = [("gate", None, "Is it okay to continue?", False), ("gate", None, "Sorry?", False),
                 ("screening", "q1", "Tell me about your recent role.", False),
                 ("screening", "q1", "", True), ("screening", "q1", "Tell me about your recent role.", False),
                 ("screening", "q2", "What is your notice period?", False),
                 ("screening", "q3", "Could you repeat your notice period?", False),
                 ("screening", "q3", "What is your expected CTC?", False),
                 ("screening", None, "Any questions for me?", False), ("screening", None, "Anything else?", False),
                 ("screening", None, "Bye.", False)]
        out = []
        for phase, key, bot, verbatim in steps:
            out.append(await script.next_line(phase=phase, current_key=key, keys=["q1", "q2", "q3"], bot_line=bot,
                                              verbatim=verbatim))
        return {"lines": out, "accounted": script.accounted, "remaining": script.remaining()}
    return [asyncio.run(go(None)), asyncio.run(go(_FakeModel(["decline", "historical", "evidence", "decline"])))]


def units_payload() -> dict:
    """Default argv on a synthetic corpus: projection, units, run ids."""
    from tests.test_m036_phone_simulator import write_corpus
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp)
        (root / "sources").mkdir()
        write_corpus(root / "sources")
        with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}), \
                patch.object(subprocess, "run", return_value=subprocess.CompletedProcess([], 1)), \
                patch.object(sim, "_tree_commit", return_value="f" * 40):
            code = sim.main(["--mode", "deterministic", "--source-dir", str(root / "sources"),
                             "--out", str(root / "out"), "--variants", "off,on", "--seeds", "17",
                             "--limit-calls", "2"])
        out = root / "out"
        projection = json.loads((out / "projection.json").read_text(encoding="utf-8"))
        units = sorted((json.loads(p.read_text(encoding="utf-8")) for p in (out / "units").glob("*.json")),
                       key=lambda u: u["run_id"])
        report = json.loads((out / "report.json").read_text(encoding="utf-8"))
        return {"code": code, "projection": projection, "units": units, "report_keys": sorted(report),
                "index_keys": sorted(json.loads((out / "index.json").read_text(encoding="utf-8"))[0])}


def _digest(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, default=str).encode()).hexdigest()


#: The portable form of a fixed snippet (equal on Python 3.12.15 and 3.15.0):
#: a mismatch here means the digest form itself moved, not the caller.
PORTABLE_PROBE = "ea0e1fa3c9aa533a46a016512bf830b285b04428e0143a658c96aa58a7f3a075"


class TestDefaultCallerIdentity(unittest.TestCase):
    def test_the_digest_form_is_python_version_independent(self):
        tree = ast.parse("class C:\n    def f(self, a, *, b=None):\n        return [a, b, 1.5, 'x']\n")
        text = json.dumps(_canonical(tree.body[0]), separators=(",", ":"))
        self.assertEqual(hashlib.sha256(text.encode()).hexdigest(), PORTABLE_PROBE)

    def test_default_path_sources_are_unchanged_from_the_base(self):
        self.assertEqual(source_digests(), GOLDEN_SOURCE)

    def test_candidate_script_rows_are_golden(self):
        self.assertEqual(_digest(script_rows()), GOLDEN_SCRIPT_ROWS)

    def test_default_units_run_ids_and_projection_are_golden(self):
        payload = units_payload()
        self.assertEqual(sorted(payload["projection"]), GOLDEN_PROJECTION_KEYS)
        self.assertEqual(_digest({k: v for k, v in payload.items()}), GOLDEN_UNITS)
        for unit in payload["units"]:
            self.assertNotIn("caller", unit)

    def test_audit_call_on_a_fixture_is_unchanged(self):
        call = _call()
        trace = [{"kind": "candidate", "phase": "screening", "server_key": "q1",
                  "provenance": "historical_verbatim", "source_turn_ids": [3], "text": "I sold courses for three years."}]
        ledger = {"items": [{"speaker": "candidate", "text": "I sold courses for three years."}],
                  "boundaries": [{"question_key": "q1", "turns": [{"speaker": "candidate",
                                                                    "text": "I sold courses for three years."}]}],
                  "cursor": 1}
        audit = audit_mod.audit_call(call, trace=trace, ledger=ledger, script_accounted=[], lines=[],
                                     tts_requests=[], segments=[], goodbye_shape=lambda t: False)
        self.assertEqual(audit["per_fact"][0]["status"], "own_boundary")
        self.assertEqual(audit["unconsumed_turn_ids"], [1, 4, 6, 8, 10])


if __name__ == "__main__":
    unittest.main()
