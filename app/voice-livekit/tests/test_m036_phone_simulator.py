"""S12 offline control, provenance and isolation tests; synthetic data only."""
from __future__ import annotations

import ast
import dataclasses
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from tools import m036_phone_simulator as sim


ROOT = Path(__file__).resolve().parents[3]
VOICE = ROOT / "app" / "voice-livekit"
FLAGS = ("PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION")


def synthetic_export(index=0):
    return {
        "session_id": f"00000000-0000-4000-8000-{index:012d}",
        "plan": {"question_count": 2, "questions": [
            {"key": "recent_role", "text": "Describe your recent role.", "mandatory": True},
            {"key": "notice", "text": "What is your notice period?", "mandatory": True},
        ]},
        "progress": [
            {"key": "recent_role", "q": 0, "first_turn": 0, "last_turn": 2, "turns": 3},
            {"key": "notice", "q": 1, "first_turn": 3, "last_turn": 4, "turns": 2},
        ],
        "turns": [
            {"i": 0, "speaker": "bot", "gate": False, "text": "Describe your recent role."},
            {"i": 1, "speaker": "candidate", "gate": False, "text": "I worked in operations for six years."},
            {"i": 2, "speaker": "candidate", "gate": False, "text": "Correction, five years, not six."},
            {"i": 3, "speaker": "bot", "gate": False, "text": "What is your notice period?"},
            {"i": 4, "speaker": "candidate", "gate": False, "text": "Thirty days."},
        ],
        "assessment": {"recommendation": "VERDICT_SENTINEL_NEVER_CANDIDATE", "overall_score": 99},
        "candidate_profile": {"skills": ["RESUME_SENTINEL_NEVER_CANDIDATE"]},
    }


def write_corpus(directory, count=115):
    for index in range(count):
        data = synthetic_export(index)
        (directory / f"{data['session_id']}.json").write_text(json.dumps(data), encoding="utf-8")


def synthetic_call():
    return sim.SourceCall(
        "00000000-0000-4000-8000-000000000000", "a" * 64,
        (sim.Question("recent_role", "Describe your recent role."),
         sim.Question("notice", "What is your notice period?")),
        (sim.SourceFact("recent_role", "I worked in operations for six years.", 1),
         sim.SourceFact("recent_role", "Correction, five years, not six.", 2),
         sim.SourceFact("notice", "Thirty days.", 4)),
    )


class TestSimulationControls(unittest.TestCase):
    def test_only_trimmed_case_insensitive_on_for_both_flags_enables_cli(self):
        values = (None, "", "off", "false", "true", "1", "invalid", " ON ", "on")
        for master in values:
            for child in values:
                with self.subTest(master=master, child=child), patch.dict(os.environ, {}, clear=True):
                    if master is not None:
                        os.environ[FLAGS[0]] = master
                    if child is not None:
                        os.environ[FLAGS[1]] = child
                    self.assertEqual(sim.simulation_enabled(), master in (" ON ", "on") and child in (" ON ", "on"))

    def test_voice_only_contract_defaults_off_and_no_browser_manifest_flags(self):
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        voice = schema["components"]["voice-livekit"]["variables"]
        import tomllib
        manifest = tomllib.loads((VOICE / "fly.phone.toml").read_text(encoding="utf-8"))
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        browser = (VOICE / "fly.toml").read_text(encoding="utf-8")
        for flag in FLAGS:
            self.assertEqual(voice[flag], {"requiredInProduction": False, "secret": False})
            self.assertEqual(manifest["env"][flag], "off")
            self.assertEqual(example.splitlines().count(flag + "=off"), 1)
            self.assertNotIn(flag, browser)

    def test_worker_imports_cannot_activate_simulator(self):
        for path in VOICE.glob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    self.assertFalse(any("m036_phone_simulator" in item.name for item in node.names), path.name)
                if isinstance(node, ast.ImportFrom):
                    self.assertNotIn("m036_phone_simulator", node.module or "", path.name)
        self.assertNotIn("m036_phone_simulator", (VOICE / "Dockerfile").read_text(encoding="utf-8"))
        workflow = (ROOT / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        self.assertIn("tools/m036_phone_simulator.py", workflow)
        self.assertIn("tools/m036_simulator_coordinator.py", workflow)

    def test_import_does_not_install_stub_sdk(self):
        code = "import sys; from tools import m036_phone_simulator; assert 'tests.test_phone_gate' not in sys.modules; assert 'agent' not in sys.modules"
        result = subprocess.run([sys.executable, "-c", code], cwd=VOICE, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


class TestSourceEvidence(unittest.TestCase):
    def test_explicit_null_progress_preserves_all_unassigned_facts(self):
        value = synthetic_export()
        value["progress"] = None
        call = sim.parse_source(value, "a" * 64)
        self.assertEqual(len(call.facts), 3)
        self.assertTrue(all(f.question_key is None for f in call.facts))
        self.assertTrue(any("progress is null" in limit for limit in call.limitations))
        del value["progress"]
        with self.assertRaises(sim.CorpusError):
            sim.parse_source(value, "a" * 64)

    def test_overlapping_ownership_does_not_guess_from_plan_order(self):
        value = synthetic_export()
        value["progress"][1]["first_turn"] = 1
        call = sim.parse_source(value, "a" * 64)
        self.assertIsNone(call.facts[0].question_key)
        self.assertIsNone(call.facts[1].question_key)
        self.assertEqual(call.facts[2].question_key, "notice")

    def test_duplicate_members_ids_and_nonfinite_json_fail(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "source.json"
            for data in ('{"a": 1, "a": 2}', '{"a": NaN}'):
                path.write_text(data, encoding="utf-8")
                with self.assertRaises(sim.CorpusError):
                    sim._load_json(path)
        value = synthetic_export()
        value["turns"][1]["i"] = 0
        with self.assertRaises(sim.CorpusError):
            sim.parse_source(value, "a" * 64)

    def test_exactly_115_sources_and_content_hashes_without_verdict_leak(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_corpus(root)
            calls = sim.load_corpus(root)
            self.assertEqual(len(calls), 115)
            self.assertEqual(len({call.source_id for call in calls}), 115)
            for call in calls:
                self.assertRegex(call.source_sha256, r"^[0-9a-f]{64}$")
                serialized = json.dumps(dataclasses.asdict(call))
                self.assertNotIn("VERDICT_SENTINEL", serialized)
                self.assertNotIn("RESUME_SENTINEL", serialized)
            self.assertEqual(calls, sim.load_corpus(root))

    def test_missing_corpus_and_wrong_count_fail_instead_of_excluding_calls(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            with self.assertRaises(sim.CorpusError):
                sim.load_corpus(root / "missing")
            for count in (0, 114, 116):
                child = root / str(count)
                child.mkdir()
                write_corpus(child, count)
                with self.subTest(count=count), self.assertRaises(sim.CorpusError):
                    sim.load_corpus(child)

    def test_one_malformed_source_aborts_the_whole_corpus(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_corpus(root)
            first = sorted(root.glob("*.json"))[0]
            for malformed in ("{", "null", "{}"):
                first.write_text(malformed, encoding="utf-8")
                with self.subTest(malformed=malformed), self.assertRaises(sim.CorpusError):
                    sim.load_corpus(root)

    def test_source_hash_changes_when_input_changes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_corpus(root)
            before = sim.load_corpus(root)[0]
            path = sorted(root.glob("*.json"))[0]
            data = json.loads(path.read_text(encoding="utf-8"))
            data["turns"][1]["text"] = "I worked in operations for seven years."
            path.write_text(json.dumps(data), encoding="utf-8")
            self.assertNotEqual(before.source_sha256, sim.load_corpus(root)[0].source_sha256)

    def test_candidate_preserves_correction_order_and_branch_unknown(self):
        candidate = sim.CandidateModel(synthetic_call())
        reply = candidate.answer("recent_role", "Describe your recent role.")
        self.assertIn("six years", reply.text)
        self.assertIn("five years", reply.text)
        self.assertLess(reply.text.index("six years"), reply.text.index("five years"))
        self.assertEqual(tuple(reply.source_turn_ids), (1, 2))
        unknown = candidate.answer("recent_role", "How many people reported to you?", probe=True)
        self.assertFalse(unknown.source_turn_ids)
        self.assertNotIn("Thirty", unknown.text)
        self.assertNotIn("six", unknown.text)
        notice = candidate.answer("notice", "What is your notice period?")
        self.assertEqual(tuple(notice.source_turn_ids), (4,))
        self.assertEqual(notice.text, "Thirty days.")

    def test_unknown_key_never_consumes_the_next_historical_answer(self):
        candidate = sim.CandidateModel(synthetic_call())
        missing = candidate.answer("unknown", "What was your salary?")
        self.assertEqual(tuple(missing.source_turn_ids), ())
        self.assertNotIn("Thirty", missing.text)
        known = candidate.answer("notice", "What is your notice period?")
        self.assertEqual(tuple(known.source_turn_ids), (4,))

    def test_garble_is_never_repaired_into_an_invented_number(self):
        call = dataclasses.replace(synthetic_call(), facts=(sim.SourceFact("notice", "thir uh teen fif", 4),))
        reply = sim.CandidateModel(call).answer("notice", "What is your notice period?")
        self.assertEqual(reply.text, "thir uh teen fif")
        self.assertEqual(tuple(reply.source_turn_ids), (4,))


class TestCoordinatorSessions(unittest.IsolatedAsyncioTestCase):
    async def run_call(self, **kwargs):
        result = await sim.run_deterministic_call(synthetic_call(), variant=kwargs.pop("variant", "off"), seed=17, **kwargs)
        self.assertEqual(result["live_tasks"], 0)
        self.assertEqual(result["cleanup_cancelled_tasks"], 0)
        self.assertTrue(result["natural_cleanup"], result["failure_site"])
        self.assertIsNone(result["failure_type"], result["failure_site"])
        self.assertEqual(result["api_violations"], [])
        return result

    async def test_real_gate_preloop_plan_qna_goodbye_and_strict_cas(self):
        result = await self.run_call()
        self.assertEqual(result["outcome"], "completed")
        self.assertTrue(result["full_session"])
        self.assertEqual(result["cursor"], 2)
        self.assertEqual(result["cas_count"], 2)
        self.assertTrue(result["goodbye_delivered"])
        self.assertEqual(result["facts"], {"assigned": 3, "supplied": 3, "unconsumed_turn_ids": [],
                                          "supplied_not_persisted_turn_ids": []})
        self.assertEqual([b["question_key"] for b in result["boundaries"]], ["recent_role", "notice"])
        self.assertEqual([b["expected_index"] for b in result["boundaries"]], [0, 1])
        candidate = [r for r in result["trace"] if r["kind"] == "candidate"]
        self.assertEqual(candidate[0]["source_turn_ids"], (1, 2))
        self.assertEqual(candidate[1]["source_turn_ids"], (4,))
        self.assertEqual(candidate[-1]["provenance"], "synthetic_qna_decline_control")
        assistant = [r for r in result["trace"] if r["kind"] == "assistant"]
        self.assertEqual([r["phase"] for r in assistant], ["screening", "wind_down", "closing"])
        self.assertTrue(all(r["events"] == ["first_frame", "output_start", "playout_end"] for r in assistant))
        self.assertEqual(result["api_events"][0]["event"], "classify.human")
        self.assertEqual(result["api_events"][-1]["event"], "assessment.completed")
        self.assertEqual(result["counters"]["_conflict_reask_counts"], {})
        self.assertTrue(result["strict_agent_client_bound"])

    async def test_actual_prompt_assembly_and_stream_chunks_include_history(self):
        result = await self.run_call()
        self.assertEqual(len(result["prompt_snapshots"]), 3)
        for prompt in result["prompt_snapshots"]:
            self.assertTrue(prompt["system"])
            self.assertTrue(any(m["role"] == "developer" for m in prompt["messages"]))
            self.assertTrue(any(m["role"] == "user" for m in prompt["messages"]))
            self.assertEqual(prompt["settings"]["adapter"], "deterministic")
            self.assertIsNone(prompt["settings"]["provider"])
        self.assertIn("Correction, five years", json.dumps(result["prompt_snapshots"][1]["messages"]))
        assistant = [r["text"] for r in result["trace"] if r["kind"] == "assistant"]
        self.assertEqual(["".join(c) for c in result["streamed_chunks"]], assistant)

    async def test_target_off_isolated_from_harness_on_and_restores_environment(self):
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "on", "PHONE_M036_SIMULATION": "on",
                                     "PHONE_LLM_API_KEY": "NEVER_INHERIT_SENTINEL"}):
            result = await self.run_call()
            self.assertEqual(result["profile"], {"PHONE_M036_BUNDLE": "off", "PHONE_M036_SIMULATION": "off"})
            self.assertEqual(os.environ["PHONE_M036_BUNDLE"], "on")
            self.assertNotIn("NEVER_INHERIT_SENTINEL", json.dumps(result))

    async def test_current_off_on_equivalence_and_seed_reproducibility(self):
        first = await self.run_call()
        repeated = await self.run_call()
        on = await self.run_call(variant="on")
        for key in ("trace", "prompt_snapshots", "streamed_chunks", "boundaries", "counters", "outcome", "cas_count"):
            self.assertEqual(first[key], repeated[key], key)
            self.assertEqual(first[key], on[key], key)
        other = await sim.run_deterministic_call(synthetic_call(), variant="off", seed=29)
        self.assertNotEqual(first["streamed_chunks"], other["streamed_chunks"])
        self.assertEqual(first["trace"], other["trace"])

    async def test_gate_controls_do_not_grant_consent_or_reach_cas(self):
        for failure in ("gate_declined", "gate_machine", "gate_unavailable"):
            with self.subTest(failure=failure):
                result = await self.run_call(failure=failure)
                self.assertEqual(result["outcome"], "gate_terminal")
                self.assertEqual(result["cursor"], 0)
                self.assertEqual(result["cas_count"], 0)
                self.assertFalse(any(r["event"] == "disclosure.delivered" for r in result["api_events"]))
                self.assertEqual(result["prompt_snapshots"], [])

    async def test_transport_and_persistence_failures_are_named_and_bounded(self):
        expected = {"empty_generation": "undelivered_generation", "stream_tail_veto": "undelivered_generation",
                    "output_failure": "output_failure", "disconnect": "terminal:disconnect",
                    "cas_failure": "terminal:persistence_failed"}
        for failure, outcome in expected.items():
            with self.subTest(failure=failure):
                result = await self.run_call(failure=failure)
                self.assertEqual(result["outcome"], outcome)
                self.assertFalse(result["goodbye_delivered"])
                self.assertNotEqual(result["outcome"], "completed")
                self.assertFalse(result["full_session"])
                self.assertTrue(result["bounded_terminal"])

    async def test_late_and_duplicate_delivery_do_not_double_commit(self):
        for failure in ("duplicate_delivery", "stale_delivery"):
            with self.subTest(failure=failure):
                result = await self.run_call(failure=failure)
                self.assertEqual(result["cas_count"], 2)
                self.assertEqual(result["outcome"], "completed")

    async def test_persona_branching_never_spends_a_future_source_answer(self):
        for persona in ("repeat", "questions", "decline", "callback", "withdrawal"):
            with self.subTest(persona=persona):
                result = await self.run_call(persona=persona)
                first = next(r for r in result["trace"] if r["kind"] == "candidate")
                self.assertEqual(first["source_turn_ids"], ())
                self.assertEqual(first["question_key"], "recent_role")
                if persona in {"callback", "withdrawal"}:
                    self.assertEqual(result["cursor"], 0)
                    self.assertNotEqual(result["outcome"], "completed")
                else:
                    self.assertEqual(result["outcome"], "completed")

    async def test_fake_endpoint_and_wrong_cas_fail_closed(self):
        from tools.m036_simulator_coordinator import strict_client_class
        from tests import test_phone_gate as helpers
        import phone
        call = synthetic_call()
        client = strict_client_class(helpers, phone)(call, helpers._default_state())
        with self.assertRaises(AssertionError):
            client.delete_candidate()
        with self.assertRaises(AssertionError):
            await client.commit_boundary("s", "recent_role", 0, "q:recent_role", [])
        client.started = True
        await client.commit_boundary("s", "recent_role", 0, "q:recent_role", [])
        repeat = await client.commit_boundary("s", "recent_role", 0, "q:recent_role", [])
        self.assertTrue(repeat.duplicate)
        self.assertEqual(len(client.boundaries), 1)
        with self.assertRaises(AssertionError):
            await client.commit_boundary("s", "recent_role", 1, "wrong", [])
        with self.assertRaises(AssertionError):
            await client.complete_assessment("a", "s")

    async def test_speaker_factory_fingerprint_captures_production_settings_without_keys(self):
        from tools.m036_simulator_coordinator import speaker_factory_fingerprint
        import agent
        with sim.network_forbidden(), patch.dict(os.environ, {
            "PHONE_LLM_SDK": "openai", "PHONE_PRIMARY_MODEL": "deepseek-v4-flash",
            "PHONE_LLM_BASE_URL": "https://api.deepseek.com/v1",
            "PHONE_LLM_REASONING_EFFORT": "none", "PHONE_LLM_API_KEY": "NEVER_EXPOSE_SENTINEL",
        }, clear=True):
            result = speaker_factory_fingerprint(agent)
        self.assertEqual(result["temperature"], 0.6)
        self.assertEqual(result["reasoning_effort"], "none")
        self.assertEqual(result["sdk"], "openai")
        self.assertEqual(result["model"], "deepseek-v4-flash")
        self.assertEqual(result["endpoint_host"], "api.deepseek.com")
        self.assertFalse(result["deployment_verified"])
        self.assertNotIn("NEVER_EXPOSE_SENTINEL", json.dumps(result))
        self.assertRegex(result["sha256"], r"^[0-9a-f]{64}$")

    async def test_agent_callback_tools_share_strict_booking_store_and_capture_fixed_copy(self):
        from tools.m036_simulator_coordinator import bind_agent_transport, strict_client_class
        from tests import test_phone_gate as helpers
        import phone
        class Base:
            def __init__(self, instructions):
                self.instructions = instructions
        start = "2026-12-02T09:30:00Z"
        for failure in ("none", "booking_failure"):
            client = strict_client_class(helpers, phone)(synthetic_call(), helpers._default_state(), failure)
            client.proposals[start] = {"starts_at": start, "ends_at": "2026-12-02T10:00:00Z",
                                       "weekday": "Wednesday", "ist_date": "2026-12-02",
                                       "ist_time": "15:00", "time_zone": "Asia/Kolkata"}
            spoken = []
            session = type("Session", (), {"say": lambda self, text: (spoken.append(text), helpers._FakeSpeech())[1]})()
            agent = phone.phone_agent_class(Base)("instructions", client=helpers.FakeEventClient(),
                                                   attempt_id="synthetic", say=None, native_turns=False)
            bind_agent_transport(agent, client, session)
            await agent.propose_callback(start)
            self.assertEqual(client.bookings[start], "proposed")
            self.assertTrue(agent.callback_confirmation_pending())
            self.assertEqual(len(spoken), 1)
            await agent.confirm_callback()
            self.assertEqual(len(spoken), 2)
            self.assertFalse(agent.callback_confirmation_pending())
            self.assertEqual(client.bookings[start], "confirmed" if failure == "none" else "proposed")
            self.assertEqual(agent.bookings[-1].booked, failure == "none")
            self.assertEqual(client.violations, [])


class TestCliBoundaries(unittest.TestCase):
    def test_profile_environment_removes_all_credentials_and_child_switches(self):
        with patch.dict(os.environ, {"PHONE_LLM_API_KEY": "secret", "DATABASE_URL": "secret",
                                     "PHONE_M036_SIMULATION": "on", "PHONE_M036_BUNDLE": "on",
                                     "PHONE_FUTURE_CHILD": "on"}):
            off = sim.profile_environment("off")
        self.assertNotIn("PHONE_LLM_API_KEY", off)
        self.assertNotIn("DATABASE_URL", off)
        self.assertNotIn("PHONE_FUTURE_CHILD", off)
        self.assertEqual(off["PHONE_M036_BUNDLE"], "off")
        self.assertEqual(off["PHONE_M036_SIMULATION"], "off")

    def test_profile_never_inherits_the_s13_child_switch(self):
        # M036 S13: a general follow-up switch set in the parent environment
        # never reaches a simulated worker; the harness pins only the master.
        for variant in ("off", "on"):
            with patch.dict(os.environ, {"PHONE_GENERAL_FOLLOWUPS": "on",
                                         "PHONE_REPEAT_PRESENCE_REPAIR": "on"}):
                env = sim.profile_environment(variant)
            self.assertNotIn("PHONE_GENERAL_FOLLOWUPS", env)
            self.assertNotIn("PHONE_REPEAT_PRESENCE_REPAIR", env)
            self.assertEqual(env["PHONE_M036_BUNDLE"], variant)

    def test_external_modes_fail_before_importing_stub_sdk_or_reading_credentials(self):
        for mode in ("provider", "sdk", "audio"):
            code = ("import sys; from tools import m036_phone_simulator as s; "
                    f"result=s.main(['--mode','{mode}','--source-dir','missing','--out','missing','--env-file','missing']); "
                    "assert result == 2; assert 'tests.test_phone_gate' not in sys.modules")
            result = subprocess.run([sys.executable, "-c", code], cwd=VOICE, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)

    def test_output_in_repository_and_reuse_are_forbidden(self):
        with self.assertRaises(sim.CorpusError):
            sim._safe_output(str(VOICE / "unsafe-output"))
        with tempfile.TemporaryDirectory() as temp:
            with self.assertRaises(sim.CorpusError):
                sim._safe_output(temp)
            other = Path(temp) / "another-checkout"
            other.mkdir()
            (other / ".git").write_text("gitdir: nowhere", encoding="utf-8")
            with self.assertRaises(sim.CorpusError):
                sim._safe_output(str(other / "artifacts"))

    def test_worker_refuses_missing_capability_even_with_matching_profile(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, sim.profile_environment("off"), clear=True):
            (Path(temp) / "manifest.json").write_text("{}", encoding="utf-8")
            self.assertEqual(sim.main(["--worker", "--mode", "deterministic", "--source-dir", "missing",
                                       "--out", temp, "--variants", "off", "--seeds", "17"]), 2)

    def test_complete_460_session_cli_with_synthetic_sources(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "sources"
            source.mkdir()
            write_corpus(source)
            output = root / "output"
            env = sim.profile_environment("on")
            env["PHONE_M036_SIMULATION"] = "on"
            result = subprocess.run([sys.executable, str(VOICE / "tools/m036_phone_simulator.py"),
                                     "--mode", "deterministic", "--source-dir", str(source),
                                     "--variants", "off,on", "--seeds", "17,29", "--out", str(output)],
                                    cwd=VOICE, env=env, capture_output=True, text=True, timeout=180)
            self.assertEqual(result.returncode, 0, result.stderr)
            report = json.loads((output / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["attempted_coordinator_runs"], 460)
            self.assertEqual(report["completed_plan_runs"], 460)
            self.assertEqual(report["full_deterministic_sessions"], 460)
            self.assertEqual(report["failed_runs"], 0)
            self.assertEqual(report["adversarial"]["specified_runs"], 96)
            self.assertEqual(report["adversarial"]["executed_runs"], 84)
            self.assertEqual(report["adversarial"]["unavailable_runs"], 12)
            self.assertEqual(report["adversarial"]["diagnostic_failures"], 0)
            self.assertEqual(report["status"], "INSUFFICIENT")
            self.assertFalse(report["release_authorized"])
            self.assertEqual(len(list(output.glob("index-*.json"))), 4)
            self.assertFalse((output / ".worker-capability").exists())
            self.assertNotIn("I worked in operations", result.stdout + result.stderr)

    def test_network_guard_blocks_dns_and_outbound_socket(self):
        import socket
        with sim.network_forbidden():
            with self.assertRaises(AssertionError):
                socket.getaddrinfo("example.invalid", 443)
            with self.assertRaises(AssertionError):
                socket.create_connection(("127.0.0.1", 443))

    def test_no_empty_denominator_can_be_reported_as_pass(self):
        report = sim.build_report([], {"count": 115})
        self.assertEqual(report["status"], "INSUFFICIENT")
        self.assertEqual(report["qualified_full_sessions"], 0)
        self.assertFalse(report["release_authorized"])
        self.assertEqual(len(report["requirements"]), 38)
        self.assertTrue(all(row["status"] == "INSUFFICIENT" and row["denominator"] == 0
                            for row in report["requirements"]))


if __name__ == "__main__":
    unittest.main()
