"""S12 simulator: corpus, candidate policy, strict API, audit, report, profiles.

Bare-Python suite (no SDK needed); synthetic data only. The real-SDK
conversation tests live in ``tests.test_m036_simulator_sdk``.
"""
from __future__ import annotations

import ast
import asyncio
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
from tools import m036_simulator_audit as audit_mod
from tools import m036_simulator_scenarios as scenarios
from tools.m036_simulator_session import CandidateScript, EvidenceCandidateModel, MAX_INSERTED_PER_KEY, numbers_supported


ROOT = Path(__file__).resolve().parents[3]
VOICE = ROOT / "app" / "voice-livekit"
FLAGS = ("PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION")
SIM_MODULES = ("m036_phone_simulator", "m036_simulator_session", "m036_simulator_sdk", "m036_simulator_api",
               "m036_simulator_audit", "m036_simulator_provider", "m036_simulator_scenarios",
               "m036_simulator_evidence", "m036_simulator_clock", "m036_simulator_eval")


def synthetic_export(index=0):
    return {
        "session_id": f"00000000-0000-4000-8000-{index:012d}",
        "started_ist": "2026-11-01 10:00",
        "plan": {"question_count": 2, "questions": [
            {"key": "recent_role", "text": "Describe your recent role.", "mandatory": True},
            {"key": "notice", "text": "What is your notice period?", "mandatory": True},
        ]},
        "progress": [
            {"key": "recent_role", "q": 0, "first_turn": 0, "last_turn": 3, "turns": 3},
            {"key": "notice", "q": 1, "first_turn": 4, "last_turn": 5, "turns": 2},
        ],
        "turns": [
            {"i": 0, "speaker": "bot", "gate": False, "text": "Describe your recent role. [interrupted question]"},
            {"i": 1, "speaker": "candidate", "gate": False, "text": "I worked in operations for six years."},
            {"i": 2, "speaker": "candidate", "gate": False, "text": "Correction, five years, not six."},
            {"i": 3, "speaker": "bot", "gate": False, "text": "Thanks."},
            {"i": 4, "speaker": "bot", "gate": False, "text": "What is your notice period?"},
            {"i": 5, "speaker": "candidate", "gate": False, "text": "Thirty days."},
        ],
        "assessment": {"recommendation": "VERDICT_SENTINEL_NEVER_CANDIDATE", "overall_score": 99},
        "verdict": "VERDICT_SENTINEL_NEVER_CANDIDATE",
        "candidate_profile": {"skills": ["RESUME_SENTINEL_SCORER_ONLY"]},
    }


def write_corpus(directory, count=115):
    for index in range(count):
        data = synthetic_export(index)
        (directory / f"{data['session_id']}.json").write_text(json.dumps(data), encoding="utf-8")


def synthetic_call(*, gate=True):
    facts = []
    if gate:
        facts += [sim.SourceFact(None, "Yes, speaking.", 1, gate=True), sim.SourceFact(None, "Yes, fine.", 3, gate=True)]
    facts += [sim.SourceFact("recent_role", "I worked in operations for six years.", 5),
              sim.SourceFact("recent_role", "Correction, five years, not six.", 6, follows_candidate=True),
              sim.SourceFact("notice", "Thirty days.", 8)]
    return sim.SourceCall("00000000-0000-4000-8000-000000000000", "a" * 64,
                          (sim.Question("recent_role", "Describe your recent role."),
                           sim.Question("notice", "What is your notice period?")), tuple(facts))


def run(coro):
    return asyncio.run(coro)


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

    def test_cli_refuses_to_start_unless_master_and_simulation_are_on(self):
        for master, child in (("off", "on"), ("on", "off"), ("", "")):
            with self.subTest(master=master, child=child), patch.dict(os.environ, {FLAGS[0]: master, FLAGS[1]: child}):
                self.assertEqual(sim.main(["--mode", "deterministic", "--source-dir", "missing",
                                           "--out", "missing"]), 2)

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

    def test_no_production_module_imports_the_simulator_and_ci_compiles_it(self):
        for path in VOICE.glob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"))
            for node in ast.walk(tree):
                names = [item.name for item in node.names] if isinstance(node, ast.Import) else (
                    [node.module or ""] if isinstance(node, ast.ImportFrom) else [])
                for name in names:
                    self.assertFalse(any(m in name for m in SIM_MODULES), path.name)
        dockerfile = (VOICE / "Dockerfile").read_text(encoding="utf-8")
        workflow = (ROOT / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        for module in SIM_MODULES:
            self.assertNotIn(module, dockerfile)
            self.assertIn(f"tools/{module}.py", workflow)
        self.assertIn("M036_SIMULATOR_SDK_REQUIRED=1", workflow)
        self.assertNotIn("m036_simulator_coordinator", workflow)

    def test_import_does_not_install_stub_sdk_or_production_modules(self):
        code = ("import sys; from tools import m036_phone_simulator, m036_simulator_session, m036_simulator_scenarios; "
                "assert 'tests.test_phone_gate' not in sys.modules; assert 'agent' not in sys.modules; "
                "assert 'livekit.agents' not in sys.modules")
        result = subprocess.run([sys.executable, "-c", code], cwd=VOICE, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)


class TestSourceEvidence(unittest.TestCase):
    def test_every_candidate_turn_is_kept_with_barge_in_and_continuation_provenance(self):
        call = sim.parse_source(synthetic_export(), "a" * 64)
        self.assertEqual([f.turn_id for f in call.facts], [1, 2, 5])
        self.assertEqual([f.interrupted for f in call.facts], [True, False, False])
        self.assertEqual([f.follows_candidate for f in call.facts], [False, True, False])
        self.assertEqual([f.question_key for f in call.facts], ["recent_role", "recent_role", "notice"])

    def test_explicit_null_progress_preserves_all_facts_owned_by_the_transcript(self):
        value = synthetic_export()
        value["progress"] = None
        call = sim.parse_source(value, "a" * 64)
        self.assertEqual(len(call.facts), 3)
        self.assertEqual([f.question_key for f in call.facts], ["recent_role", "recent_role", "notice"])
        self.assertTrue(any("progress is null" in limit for limit in call.limitations))
        del value["progress"]
        with self.assertRaises(sim.CorpusError):
            sim.parse_source(value, "a" * 64)

    def test_ownership_follows_the_transcript_not_misnumbered_progress_ranges(self):
        """Provider smoke finding: the export's progress ranges use another
        turn numbering (expected CTC credited to current CTC), which put
        historical answers on the wrong simulated question."""
        value = synthetic_export()
        value["progress"][0].update(first_turn=0, last_turn=0)
        value["progress"][1].update(first_turn=1, last_turn=3)  # shifted: claims the role answers
        call = sim.parse_source(value, "a" * 64)
        self.assertEqual([f.question_key for f in call.facts], ["recent_role", "recent_role", "notice"])

    def test_transcript_owners_skip_ahead_reask_and_post_invite_qna(self):
        plan = [("q1", "Tell me about your most recent role."), ("q2", "How did results compare to targets?"),
                ("q3", "How much talk time did you average and how many calls a day?"),
                ("q4", "What is your notice period?")]
        turns = [
            {"i": 0, "speaker": "bot", "gate": True, "text": "This call is recorded. Is it okay to continue?"},
            {"i": 1, "speaker": "candidate", "gate": True, "text": "Yes."},
            {"i": 2, "speaker": "bot", "gate": False, "text": "Tell me about your most recent role."},
            {"i": 3, "speaker": "candidate", "gate": False, "text": "Sales at a startup."},
            # The bot skips q2 and asks q3 (one ahead is allowed).
            {"i": 4, "speaker": "bot", "gate": False, "text": "Nice. How much talk time did you average, and how many calls a day?"},
            {"i": 5, "speaker": "candidate", "gate": False, "text": "Three hours, 150 calls."},
            {"i": 6, "speaker": "bot", "gate": False, "text": "Got it, three hours."},  # an acknowledgement asks nothing
            {"i": 7, "speaker": "candidate", "gate": False, "text": "Sometimes 200."},
            {"i": 8, "speaker": "bot", "gate": False, "text": "And what is your notice period?"},
            {"i": 9, "speaker": "candidate", "gate": False, "text": "30 days."},
            {"i": 10, "speaker": "bot", "gate": False, "text": "Do you have any questions for me?"},
            {"i": 11, "speaker": "candidate", "gate": False, "text": "What are the timings?"},
        ]
        self.assertEqual(sim.transcript_owners(turns, plan), {3: "q1", 5: "q3", 7: "q3", 9: "q4", 11: None})
        # An older call that closed straight after the last answer: later lines are Q&A.
        closing = turns[:10] + [{"i": 10, "speaker": "bot", "gate": False,
                                  "text": "Thank you so much for your time today. The team will review everything."},
                                 turns[11]]
        self.assertIsNone(sim.transcript_owners(closing, plan)[11])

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

    def test_exactly_115_sources_and_no_verdict_or_profile_in_candidate_evidence(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_corpus(root)
            calls = sim.load_corpus(root)
            self.assertEqual(len(calls), 115)
            manifest = json.dumps(sim.source_manifest(calls))
            for call in calls:
                self.assertRegex(call.source_sha256, r"^[0-9a-f]{64}$")
                evidence = json.dumps([dataclasses.asdict(f) for f in call.facts])
                self.assertNotIn("VERDICT_SENTINEL", evidence)
                self.assertNotIn("RESUME_SENTINEL", evidence)
                self.assertNotIn("VERDICT_SENTINEL", json.dumps(dataclasses.asdict(call)))
                # Scorer-only context carries the profile and call time; never the verdict.
                self.assertIn("RESUME_SENTINEL", json.dumps(call.scoring_context))
                self.assertEqual(call.scoring_context["call_timestamp_ist"], "2026-11-01 10:00")
            self.assertNotIn("VERDICT_SENTINEL", manifest)
            self.assertNotIn("RESUME_SENTINEL", manifest)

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


class TestCandidateScript(unittest.TestCase):
    keys = ["recent_role", "notice"]

    def test_replays_every_turn_in_order_and_accounts_unneeded_gate_turns(self):
        script = CandidateScript(synthetic_call())

        async def drive():
            lines = [await script.next_line(phase="gate", current_key="recent_role", keys=self.keys, bot_line="")]
            # The simulated gate concluded after one reply: the second gate turn is accounted.
            for key in ("recent_role", "recent_role", "notice"):
                lines.append(await script.next_line(phase="screening", current_key=key, keys=self.keys, bot_line="Q"))
            return lines
        lines = run(drive())
        self.assertEqual([line["source_turn_ids"] for line in lines], [[1], [5], [6], [8]])
        self.assertTrue(all(line["provenance"] == "historical_verbatim" for line in lines))
        self.assertTrue(lines[2]["continues_candidate"])
        self.assertEqual(script.accounted, [{"source_turn_id": 3, "reason": "gate_concluded_earlier_in_simulation"}])
        self.assertEqual(script.remaining(), 0)

    def test_new_probe_is_declined_without_consuming_the_next_historical_answer(self):
        script = CandidateScript(synthetic_call(gate=False))

        async def drive():
            await script.next_line(phase="screening", current_key="recent_role", keys=self.keys, bot_line="Q1")
            await script.next_line(phase="screening", current_key="recent_role", keys=self.keys, bot_line="Q1")
            # The bot probes recent_role again; the next source turn belongs to notice.
            return await script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                          bot_line="How many people reported to you?")
        probe = run(drive())
        self.assertEqual(probe["provenance"], "declined_no_evidence")
        self.assertEqual(probe["source_turn_ids"], [])
        self.assertNotIn("Thirty", probe["text"])
        self.assertEqual(script.peek().turn_id, 8)

    def test_bounded_probes_then_the_history_is_delivered_not_dropped(self):
        script = CandidateScript(synthetic_call(gate=False))

        async def drive():
            out = []
            for _ in range(2):
                out.append(await script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                                  bot_line="Q"))
            for _ in range(MAX_INSERTED_PER_KEY + 1):
                out.append(await script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                                  bot_line="probe"))
            return out
        out = run(drive())
        self.assertEqual([line["provenance"] for line in out[2:]],
                         ["declined_no_evidence"] * MAX_INSERTED_PER_KEY + ["historical_forced_chronological"])
        self.assertEqual(script.remaining(), 0)

    def test_provider_branch_consumes_reformulated_facts_and_accounts_passed_questions(self):
        """Smoke finding: a model reformulation must consume the facts it used,
        and an answer to a question the bot moved past is accounted, never
        replayed into a later question or the Q&A."""
        class Model:
            def __init__(self, decisions):
                self.decisions = list(decisions)

            async def decide(self, call, **kwargs):
                return self.decisions.pop(0)

        model = Model([{"action": "evidence", "text": "Six years, well five really.", "source_turn_ids": [5, 6],
                        "model": "ok"}, {"action": "decline", "model": "ok"}])
        script = CandidateScript(synthetic_call(gate=False), model=model)
        script.spoke_on.add("recent_role")  # a follow-up on the key, not its first reply
        first = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys, bot_line="Q1"))
        self.assertEqual(first["provenance"], "reformulated_from_evidence")
        # Both cited facts were spoken inside that line: neither is replayed again.
        self.assertEqual(script.peek().turn_id, 8)
        self.assertEqual({r["source_turn_id"]: r["reason"] for r in script.accounted},
                         {5: "reformulated_into_earlier_line", 6: "reformulated_into_earlier_line"})

        model = Model([{"action": "decline", "model": "ok"}] * 4)
        script = CandidateScript(synthetic_call(gate=False), model=model)
        script.spoke_on.add("recent_role")
        run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys, bot_line="Q1"))
        # The bot moved on to notice: the unanswered recent_role facts are accounted.
        line = run(script.next_line(phase="screening", current_key="notice", keys=self.keys,
                                    bot_line="What is your notice period?"))
        self.assertEqual([r["reason"] for r in script.accounted], ["question_passed_in_branch"] * 2)
        self.assertNotIn(line["source_turn_ids"], ([5], [6]))
        # Deterministic replay (no model) never skips: history is forced through.
        plain = CandidateScript(synthetic_call(gate=False))
        plain.account_passed_questions("notice", self.keys)
        self.assertEqual(plain.accounted, [])

    def test_after_the_plan_a_leftover_answer_is_said_verbatim_not_sent_to_the_model(self):
        """Provider smoke finding: in the Q&A phase the candidate model turned
        the candidate's remaining answer fragment into a decline, which the
        Q&A judge took as "no questions" and the source turns were lost."""
        class Model:
            calls = 0

            async def decide(self, call, **kwargs):
                Model.calls += 1
                return {"action": "decline", "model": "ok"}

        script = CandidateScript(synthetic_call(gate=False), model=Model())
        script.index = 2  # the notice answer is left when the plan is over
        line = run(script.next_line(phase="screening", current_key=None, keys=self.keys,
                                    bot_line="Do you have any questions for me?"))
        self.assertEqual((line["provenance"], line["text"]), ("historical_verbatim", "Thirty days."))
        self.assertEqual(Model.calls, 0)

    def test_first_reply_on_an_answered_plan_question_is_the_source_answer_not_a_model_call(self):
        """Provider smoke finding: the candidate model declined "tell me about
        yourself" although the real candidate answered it at length."""
        class Model:
            calls = 0

            async def decide(self, call, **kwargs):
                Model.calls += 1
                return {"action": "decline", "model": "ok"}

        script = CandidateScript(synthetic_call(gate=False), model=Model())
        first = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                     bot_line="Describe your recent role."))
        self.assertEqual((first["provenance"], first["source_turn_ids"], Model.calls), ("historical_verbatim", [5], 0))
        # A later bot line on the same key (a probe) still asks the model.
        probe = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                     bot_line="How many people reported to you?"))
        self.assertEqual((probe["provenance"], Model.calls), ("declined_no_evidence", 1))

    def test_a_barge_in_or_split_continuation_is_said_verbatim_never_reformulated(self):
        class Model:
            calls = 0

            async def decide(self, call, **kwargs):
                Model.calls += 1
                return {"action": "evidence", "text": "Something else.", "source_turn_ids": [8], "model": "ok"}

        script = CandidateScript(synthetic_call(gate=False), model=Model())
        script.spoke_on.add("recent_role")
        line = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                    bot_line="And how big was the team?", verbatim=True))
        self.assertEqual((line["provenance"], line["source_turn_ids"], Model.calls), ("historical_verbatim", [5], 0))

    def test_a_barge_whose_turn_no_longer_fits_is_deferred_without_side_effects(self):
        class Model:
            async def decide(self, call, **kwargs):
                raise AssertionError("a deferred barge must not ask the model")

        script = CandidateScript(synthetic_call(gate=False), model=Model())
        script.index = 2  # the next source turn belongs to notice; the bot is still on recent_role
        line = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                    bot_line="Q", verbatim=True))
        self.assertEqual(line, {"defer": True})
        self.assertEqual((script.peek().turn_id, script.lines, script.spoke_on), (8, [], set()))

    def test_model_cannot_plant_a_later_questions_answer_on_a_question_the_bot_is_not_asking(self):
        class Model:
            async def decide(self, call, **kwargs):
                return {"action": "historical", "model": "ok"}

        script = CandidateScript(synthetic_call(gate=False), model=Model())
        script.index = 2  # next source answer: notice
        refused = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                       bot_line="Which tools did you use?"))
        self.assertEqual((refused["provenance"], refused["model"]), ("declined_no_evidence",
                                                                      "historical_refused_other_question"))
        self.assertEqual(script.peek().turn_id, 8)
        asked = run(script.next_line(phase="screening", current_key="recent_role", keys=self.keys,
                                     bot_line="And what is your notice period?"))
        self.assertEqual((asked["provenance"], asked["source_turn_ids"]), ("historical_model_matched", [8]))

    def test_reask_of_an_uncommitted_question_repeats_the_candidates_own_words_once(self):
        """Reconnect/unheard re-ask: the candidate says its evidenced answer again,
        never a decline that would make the harness lose the answer itself."""
        script = CandidateScript(synthetic_call(gate=False))

        async def drive():
            out = []
            for key in ("recent_role", "recent_role", "notice"):
                out.append(await script.next_line(phase="screening", current_key=key, keys=self.keys, bot_line="Q"))
            for _ in range(2):  # the bot asks notice again (no CAS happened)
                out.append(await script.next_line(phase="screening", current_key="notice", keys=self.keys,
                                                  bot_line="What is your notice period?"))
            return out
        out = run(drive())
        self.assertEqual(out[3]["provenance"], "repeated_own_answer_after_reask")
        self.assertEqual(out[3]["text"], "Thirty days.")
        self.assertEqual(out[3]["source_turn_ids"], [8])
        self.assertEqual(out[4]["provenance"], "declined_no_evidence")

    def test_a_probe_on_an_unanswered_key_is_still_declined(self):
        script = CandidateScript(synthetic_call(gate=False))
        line = run(script.next_line(phase="screening", current_key="notice", keys=self.keys,
                                    bot_line="What is your notice period?"))
        # notice was never answered while current: nothing to repeat.
        self.assertNotEqual(line["provenance"], "repeated_own_answer_after_reask")

    def test_garble_is_replayed_verbatim_never_repaired(self):
        call = dataclasses.replace(synthetic_call(gate=False), facts=(sim.SourceFact("notice", "thir uh teen fif", 4),))
        script = CandidateScript(call)
        line = run(script.next_line(phase="screening", current_key="notice", keys=self.keys, bot_line="Q2"))
        self.assertEqual(line["text"], "thir uh teen fif")

    def test_model_evidence_reply_with_an_invented_number_is_declined(self):
        class Response:
            def __init__(self, content):
                self.content = content

            def raise_for_status(self):
                return None

            def json(self):
                return {"choices": [{"message": {"content": json.dumps(self.content)
                                                 if not isinstance(self.content, str) else self.content}}]}

        class Client:
            def __init__(self, content):
                self.content, self.bodies = content, []

            async def post(self, url, json=None, headers=None):
                self.bodies.append(json)
                return Response(self.content)

        call = synthetic_call(gate=False)
        for content, action in (({"action": "evidence", "text": "About 12 people.", "source_turn_ids": [5]}, "decline"),
                                ({"action": "evidence", "text": "Six years, then five.", "source_turn_ids": [99]}, "decline"),
                                ({"action": "evidence", "text": "It was operations work.", "source_turn_ids": [5]}, "evidence"),
                                ({"action": "historical"}, "historical"), ("not-json", "decline")):
            client = Client(content)
            model = EvidenceCandidateModel(client, url="https://provider.invalid/x", model="m", key="k")
            decision = run(model.decide(call, bot_line="How big was the team?", next_fact=call.facts[2],
                                        current_key="recent_role"))
            self.assertEqual(decision["action"], action, content)
            prompt = json.dumps(client.bodies[0])
            self.assertNotIn("VERDICT", prompt)
            self.assertEqual(client.bodies[0]["temperature"], 0)

    def test_numbers_must_already_exist_in_cited_evidence(self):
        self.assertTrue(numbers_supported("thirty days", ["Thirty days."]))
        self.assertTrue(numbers_supported("about 30 days", ["30 days"]))
        self.assertFalse(numbers_supported("about 45 days", ["30 days"]))


def _api():
    from tests import test_phone_gate  # noqa: F401 - installs the bare SDK stubs
    import phone
    from tools.m036_simulator_api import StrictPhoneApi
    plan = {"source": "t", "question_count": 2, "questions": [
        {"key": "k1", "text": "Describe your recent role.", "mandatory": True, "hint": None},
        {"key": "k2", "text": "What is your notice period?", "mandatory": True, "hint": None}]}
    api = StrictPhoneApi(phone, attempt_id="att", session_id="ses", plan=plan)
    api.begin_leg(1)
    return api


class TestStrictFakeApi(unittest.TestCase):
    def test_assessment_writes_require_consent_and_start(self):
        api = _api()

        async def go():
            state = await api.start_assessment("att", "ses")
            self.assertFalse(state.ok)
            out = await api.commit_boundary("ses", "k1", 0, "e1", [{"speaker": "candidate", "text": "a"}])
            self.assertFalse(out.ok)
            await api.post_event("att", "disclosure.delivered", epoch=1, session_id="ses")
            self.assertTrue((await api.start_assessment("att", "ses")).ok)
            self.assertTrue((await api.commit_boundary("ses", "k1", 0, "e2", [])).ok)
        run(go())
        self.assertIn("assessment_before_consent", [v["code"] for v in api.violations])
        self.assertIn("write_before_consent", [v["code"] for v in api.violations])
        self.assertEqual(api.cursor, 1)

    def test_wrong_identity_stale_epoch_and_post_stop_writes_are_refused(self):
        api = _api()

        async def go():
            bad = await api.post_event("att", "disclosure.delivered", epoch=-5, session_id="ses")
            self.assertEqual(bad.ignored_reason, "stale_epoch")
            self.assertFalse(api.consented)
            self.assertFalse((await api.start_assessment("other", "ses")).ok)
            await api.post_event("att", "disclosure.delivered", epoch=1)
            await api.start_assessment("att", "ses")
            await api.post_event("att", "candidate.opt_out", epoch=1)
            self.assertFalse((await api.commit_boundary("ses", "k1", 0, "e1", [])).ok)
            self.assertFalse((await api.commit_item_turn("ses", "candidate", "late words", "i1")).ok)
            self.assertFalse((await api.complete_assessment("att", "ses")).ok)
        run(go())
        codes = [v["code"] for v in api.violations]
        for code in ("stale_epoch", "attempt_mismatch", "write_after_terminal", "complete_after_terminal"):
            self.assertIn(code, codes)
        self.assertEqual(api.boundaries, [])
        self.assertFalse(api.completed)

    def test_ordered_cas_wrong_key_stale_cursor_and_idempotency(self):
        api = _api()

        async def go():
            await api.post_event("att", "disclosure.delivered", epoch=1)
            await api.start_assessment("att", "ses")
            self.assertEqual((await api.commit_boundary("ses", "k2", 0, "e1", [])).status, "key_not_current")
            self.assertEqual((await api.commit_boundary("ses", "k1", 1, "e1", [])).status, "stale_cursor")
            self.assertTrue((await api.commit_boundary("ses", "k1", 0, "e2",
                                                       [{"speaker": "candidate", "text": "a"}])).ok)
            dup = await api.commit_boundary("ses", "k1", 0, "e2", [{"speaker": "candidate", "text": "a"}])
            self.assertTrue(dup.ok and dup.duplicate)
            conflict = await api.commit_boundary("ses", "k1", 0, "e2", [{"speaker": "candidate", "text": "b"}])
            self.assertFalse(conflict.ok)
            self.assertFalse((await api.complete_assessment("att", "ses")).ok)
        run(go())
        self.assertEqual([v["code"] for v in api.violations],
                         ["key_not_current", "stale_cursor", "conflicting_duplicate_cas",
                          "complete_before_plan_exhausted"])
        self.assertEqual(api.cursor, 1)

    def test_reconnect_needs_a_higher_epoch_and_old_epoch_events_are_ignored(self):
        api = _api()
        with self.assertRaises(ValueError):
            api.begin_leg(1)
        api.begin_leg(2)

        async def go():
            old = await api.post_event("att", "candidate.opt_out", epoch=1)
            self.assertEqual(old.ignored_reason, "stale_epoch")
        run(go())
        self.assertIsNone(api.terminal)

    def test_callback_confirm_requires_a_proposal_and_unknown_endpoints_fail_closed(self):
        api = _api()

        async def go():
            self.assertFalse((await api.confirm_callback("att", "2026-12-01T10:00:00Z")).ok)
            outcome, proposal = await api.propose_callback("att", "2026-12-01T10:00:00Z")
            self.assertFalse(outcome.ok)
            self.assertIsNone(proposal)
        run(go())
        self.assertIsNone(getattr(api, "dial_now", None))
        self.assertIn("unmodelled_endpoint", [v["code"] for v in api.violations])
        self.assertIn("confirm_without_proposal", [v["code"] for v in api.violations])


def _audit(call, *, boundaries, items, trace_rows, accounted=()):
    ledger = {"items": items, "boundaries": boundaries, "cursor": len(boundaries), "violations": [],
              "gate_turn_count": 1}
    return audit_mod.audit_call(call, trace=trace_rows, ledger=ledger, script_accounted=list(accounted), lines=[],
                                tts_requests=[], segments=[{"outcome": "played"}],
                                goodbye_shape=lambda text: "goodbye" in text.lower())


class TestEvidenceAudit(unittest.TestCase):
    def setUp(self):
        self.call = synthetic_call(gate=False)
        self.trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                       "server_key": f.question_key, "phase": "screening", "text": f.text} for f in self.call.facts]
        self.trace.append({"kind": "assistant", "text": "Thanks, goodbye."})
        self.items = [{"speaker": "candidate", "text": f.text} for f in self.call.facts]

    def boundaries(self, owner_of):
        rows = {}
        for fact in self.call.facts:
            rows.setdefault(owner_of(fact), []).append({"speaker": "candidate", "text": fact.text})
        return [{"question_key": k, "turns": v} for k, v in rows.items()]

    def test_correct_ownership_is_evidence_complete(self):
        result = _audit(self.call, boundaries=self.boundaries(lambda f: f.question_key), items=self.items,
                        trace_rows=self.trace)
        self.assertTrue(result["evidence_complete"], result)
        self.assertTrue(result["goodbye_delivered"])

    def test_an_answer_moved_to_the_wrong_question_fails(self):
        moved = self.boundaries(lambda f: "notice" if f.turn_id == 5 else f.question_key)
        result = _audit(self.call, boundaries=moved, items=self.items, trace_rows=self.trace)
        self.assertEqual(result["wrong_owner_turn_ids"], [5])
        self.assertFalse(result["evidence_complete"])

    def test_deleting_every_answer_fails(self):
        empty = [{"question_key": q.key, "turns": []} for q in self.call.questions]
        result = _audit(self.call, boundaries=empty, items=[], trace_rows=self.trace)
        self.assertFalse(result["evidence_complete"])
        self.assertEqual(sorted(result["lost_turn_ids"]), [5, 6, 8])
        self.assertEqual(sorted(result["not_persisted_turn_ids"]), [5, 6, 8])

    def test_an_undelivered_unaccounted_turn_makes_the_replay_partial(self):
        trace = [row for row in self.trace if row.get("source_turn_ids") != [6]]
        result = _audit(self.call, boundaries=self.boundaries(lambda f: f.question_key), items=self.items,
                        trace_rows=trace)
        self.assertEqual(result["unconsumed_turn_ids"], [6])
        self.assertFalse(result["replay_complete"])
        accounted = _audit(self.call, boundaries=self.boundaries(lambda f: f.question_key), items=self.items,
                           trace_rows=trace, accounted=[{"source_turn_id": 6, "reason": "explicit"}])
        self.assertTrue(accounted["replay_complete"])

    def test_late_correction_attached_to_the_next_question_is_labelled_not_hidden(self):
        trace = [dict(row) for row in self.trace]
        trace[1]["server_key"] = "notice"
        late = self.boundaries(lambda f: "notice" if f.turn_id == 6 else f.question_key)
        result = _audit(self.call, boundaries=late, items=self.items, trace_rows=trace)
        self.assertEqual(result["late_correction_other_key_turn_ids"], [6])
        self.assertEqual(result["wrong_owner_turn_ids"], [])


class TestCarriedContinuationAudit(unittest.TestCase):
    """Lane H (115-call replay): S01 stores the second half of a split answer
    as a carried candidate turn on the NEXT question's boundary (agent.py
    ``_m036_carried_turns``: bot line, carried turns, then the answer; the
    carried turn has no start time). The worker labels every carry with the
    ``phone_interrupted_recovery:continuation_carried`` log. The audit counted
    each such carry as ``wrong_owner`` (79 of 104 wrong-owner rows in the ON
    arm, e.g. 0cec7397 q1 -> q2). A labelled carry onto the next boundary is
    the intended S01 filing; every other copy stays a failure."""

    def setUp(self):
        self.call = synthetic_call(gate=False)
        self.trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                       "server_key": f.question_key, "phase": "screening", "text": f.text} for f in self.call.facts]
        self.trace.append({"kind": "assistant", "text": "Thanks, goodbye."})
        self.items = [{"speaker": "candidate", "text": f.text} for f in self.call.facts]
        self.bot1 = {"speaker": "bot", "text": "Describe your recent role.", "turn_started_at_ms": 1}
        self.bot2 = {"speaker": "bot", "text": "What is your notice period?", "turn_started_at_ms": 3}
        self.answer5 = {"speaker": "candidate", "text": self.call.facts[0].text, "turn_started_at_ms": 2}
        self.carried6 = {"speaker": "candidate", "text": self.call.facts[1].text, "turn_started_at_ms": None}
        self.answer8 = {"speaker": "candidate", "text": self.call.facts[2].text, "turn_started_at_ms": 4}

    def audit(self, boundaries, carry_labels):
        ledger = {"items": self.items, "boundaries": boundaries, "cursor": len(boundaries), "violations": [],
                  "gate_turn_count": 1}
        return audit_mod.audit_call(self.call, trace=self.trace, ledger=ledger, script_accounted=[], lines=[],
                                    tts_requests=[], segments=[{"outcome": "played"}],
                                    goodbye_shape=lambda text: "goodbye" in text.lower(),
                                    carry_labels=carry_labels)

    def carried_shape(self):
        return [{"question_key": "recent_role", "turns": [self.bot1, self.answer5]},
                {"question_key": "notice", "turns": [self.bot2, self.carried6, self.answer8]}]

    def test_a_labelled_carry_on_the_next_boundary_is_the_s01_filing_not_wrong_owner(self):
        result = self.audit(self.carried_shape(), carry_labels=1)
        self.assertEqual(result["wrong_owner_turn_ids"], [])
        self.assertEqual(result["carried_continuation_turn_ids"], [6])
        self.assertTrue(result["evidence_complete"], result)

    def test_the_same_shape_without_the_workers_carry_label_still_fails(self):
        for labels in (None, 0):
            with self.subTest(labels=labels):
                result = self.audit(self.carried_shape(), carry_labels=labels)
                self.assertEqual(result["wrong_owner_turn_ids"], [6])
                self.assertEqual(result["carried_continuation_turn_ids"], [])

    def test_more_carried_turns_than_labels_recognises_none(self):
        extra = {"speaker": "candidate", "text": "Thirty days.", "turn_started_at_ms": None}
        shape = [{"question_key": "recent_role", "turns": [self.bot1, self.answer5]},
                 {"question_key": "notice", "turns": [self.bot2, self.carried6, extra, self.answer8]}]
        result = self.audit(shape, carry_labels=1)
        self.assertEqual(result["wrong_owner_turn_ids"], [6])

    def test_a_timestamped_turn_in_the_middle_is_an_answer_not_a_carry(self):
        stamped = dict(self.carried6, turn_started_at_ms=5)
        shape = [{"question_key": "recent_role", "turns": [self.bot1, self.answer5]},
                 {"question_key": "notice", "turns": [self.bot2, stamped, self.answer8]}]
        self.assertEqual(self.audit(shape, carry_labels=1)["wrong_owner_turn_ids"], [6])

    def test_the_words_filed_as_another_questions_answer_still_fail(self):
        as_answer = dict(self.carried6, turn_started_at_ms=4)
        shape = [{"question_key": "recent_role", "turns": [self.bot1, self.answer5]},
                 {"question_key": "notice", "turns": [self.bot2, self.carried6, self.answer8]},
                 {"question_key": "extra", "turns": [self.bot2, as_answer]}]
        self.assertEqual(self.audit(shape, carry_labels=1)["wrong_owner_turn_ids"], [6])

    def test_a_carry_with_no_owner_boundary_before_it_still_fails(self):
        shape = [{"question_key": "notice", "turns": [self.bot2, self.carried6, self.answer8]}]
        result = self.audit(shape, carry_labels=1)
        self.assertEqual(result["wrong_owner_turn_ids"], [6])

    def test_a_carry_that_skips_a_boundary_still_fails(self):
        shape = [{"question_key": "recent_role", "turns": [self.bot1, self.answer5]},
                 {"question_key": "other", "turns": [self.bot2, {**self.answer8, "text": "Something else."}]},
                 {"question_key": "notice", "turns": [self.bot2, self.carried6, self.answer8]}]
        self.assertEqual(self.audit(shape, carry_labels=1)["wrong_owner_turn_ids"], [6])

    def test_a_presence_check_that_also_opens_another_answer_is_not_wrong_owner(self):
        """897cb21a / 5777c056 / 211de4ca ON: the candidate's bare "Hello"
        (S06 presence check, never an answer) matched the start of a later
        answer ("Hello I used to handle..."), so the audit called it
        wrong_owner. A control utterance carries no answer evidence."""
        call = sim.SourceCall("c", "a" * 64, (sim.Question("k1", "Q1?"), sim.Question("k2", "Q2?")), (
            sim.SourceFact("k1", "Hello", 1), sim.SourceFact("k1", "I sold courses for five years.", 2),
            sim.SourceFact("k2", "Hmm Hello", 3), sim.SourceFact("k2", "Can you please come again?", 4),
            sim.SourceFact("k2", "Thirty days.", 5)))
        trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                  "server_key": f.question_key, "phase": "screening", "text": f.text} for f in call.facts]
        items = [{"speaker": "candidate", "text": f.text} for f in call.facts]
        boundaries = [{"question_key": "k1", "turns": [{"speaker": "bot", "text": "Q1?"},
                                                       {"speaker": "candidate", "text": "I sold courses for five years."}]},
                      {"question_key": "k2", "turns": [{"speaker": "bot", "text": "Q2?"},
                                                       {"speaker": "candidate", "text": "Hello. Thirty days."}]}]
        result = _audit(call, boundaries=boundaries, items=items, trace_rows=trace)
        self.assertEqual(result["wrong_owner_turn_ids"], [])
        self.assertEqual(result["lost_turn_ids"], [])
        statuses = {r["source_turn_id"]: r["status"] for r in result["per_fact"]}
        self.assertEqual(statuses[1], "control_utterance_persisted")
        self.assertEqual(statuses[3], "control_utterance_persisted")
        self.assertEqual(statuses[4], "control_utterance_persisted")

    def test_an_answer_on_the_wrong_question_is_still_wrong_owner_when_it_starts_with_hello(self):
        call = sim.SourceCall("c", "a" * 64, (sim.Question("k1", "Q1?"), sim.Question("k2", "Q2?")), (
            sim.SourceFact("k1", "Hello, I sold courses for five years.", 1), sim.SourceFact("k2", "Thirty days.", 2)))
        trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                  "server_key": f.question_key, "phase": "screening", "text": f.text} for f in call.facts]
        items = [{"speaker": "candidate", "text": f.text} for f in call.facts]
        boundaries = [{"question_key": "k1", "turns": [{"speaker": "bot", "text": "Q1?"},
                                                       {"speaker": "candidate", "text": "Thirty days."}]},
                      {"question_key": "k2", "turns": [{"speaker": "bot", "text": "Q2?"},
                                                       {"speaker": "candidate",
                                                        "text": "Hello, I sold courses for five years."}]}]
        result = _audit(call, boundaries=boundaries, items=items, trace_rows=trace)
        self.assertEqual(result["wrong_owner_turn_ids"], [1, 2])

    def test_an_answer_on_the_boundary_that_covered_its_question_is_filed_correctly(self):
        """f576aaa5 ON: the pay follow-up answer also gave the notice period;
        production covered q8 with q7's boundary (covered_question_keys) and
        skipped it. The audit only looked at question_key and said wrong_owner."""
        call = sim.SourceCall("c", "a" * 64, (sim.Question("k1", "Q1?"), sim.Question("k2", "Q2?"),
                                              sim.Question("k3", "Q3?")), (
            sim.SourceFact("k1", "Eleven lakh.", 1), sim.SourceFact("k2", "Negotiable, and seven days notice.", 2),
            sim.SourceFact("k3", "Bangalore.", 3)))
        trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                  "server_key": "k1" if f.turn_id < 3 else "k3", "phase": "screening", "text": f.text}
                 for f in call.facts]
        items = [{"speaker": "candidate", "text": f.text} for f in call.facts]
        boundaries = [{"question_key": "k1", "covered_question_keys": ["k2"],
                       "turns": [{"speaker": "bot", "text": "Q1?"},
                                 {"speaker": "candidate", "text": "Eleven lakh. Negotiable, and seven days notice."}]},
                      {"question_key": "k3", "turns": [{"speaker": "bot", "text": "Q3?"},
                                                       {"speaker": "candidate", "text": "Bangalore."}]}]
        result = _audit(call, boundaries=boundaries, items=items, trace_rows=trace)
        self.assertEqual(result["wrong_owner_turn_ids"], [])
        uncovered = [dict(b, covered_question_keys=[]) for b in boundaries]
        self.assertEqual(_audit(call, boundaries=uncovered, items=items, trace_rows=trace)["wrong_owner_turn_ids"],
                         [2])

    def _swapped(self, answer):
        call = sim.SourceCall("c", "a" * 64, (sim.Question("k1", "Q1?"), sim.Question("k2", "Q2?")), (
            sim.SourceFact("k1", answer, 1), sim.SourceFact("k2", "Thirty days.", 2)))
        trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                  "server_key": f.question_key, "phase": "screening", "text": f.text} for f in call.facts]
        items = [{"speaker": "candidate", "text": f.text} for f in call.facts]
        boundaries = [{"question_key": "k1", "turns": [{"speaker": "bot", "text": "Q1?"},
                                                       {"speaker": "candidate", "text": "Thirty days."}]},
                      {"question_key": "k2", "turns": [{"speaker": "bot", "text": "Q2?"},
                                                       {"speaker": "candidate", "text": answer}]}]
        return call, trace, items, boundaries

    def test_a_real_answer_that_opens_with_control_words_on_the_wrong_question_is_wrong_owner(self):
        """Lane H review finding 2: a content answer that merely STARTS like a
        control utterance is answer evidence; filed on another question it is
        a true mis-filing and must fail."""
        for answer in ("Can you hear me? Twelve lakhs per annum.",
                       "Yes, repeat customers were about forty percent.",
                       "Pardon me, I meant twelve lakhs fixed."):
            with self.subTest(answer=answer):
                call, trace, items, boundaries = self._swapped(answer)
                result = _audit(call, boundaries=boundaries, items=items, trace_rows=trace)
                self.assertEqual(result["wrong_owner_turn_ids"], [1, 2],
                                 {r["source_turn_id"]: r["status"] for r in result["per_fact"]})

    def test_a_real_answer_that_opens_with_control_words_and_is_on_no_boundary_is_lost(self):
        for answer in ("Can you hear me? Twelve lakhs per annum.",
                       "Pardon me, I meant twelve lakhs fixed."):
            with self.subTest(answer=answer):
                call, trace, items, boundaries = self._swapped(answer)
                boundaries[1]["turns"] = boundaries[1]["turns"][:1]
                boundaries[0]["turns"] = boundaries[0]["turns"][:1]
                result = _audit(call, boundaries=boundaries, items=items, trace_rows=trace)
                self.assertIn(1, result["lost_turn_ids"],
                              {r["source_turn_id"]: r["status"] for r in result["per_fact"]})

    def test_pure_control_detector_rejects_any_content_word(self):
        for text in ("Hello", "Hmm Hello", "Can you please come again?", "Hello Sorry, could you please pardon again?",
                     "Sorry, can you repeat the last question please?", "Can you hear me?",
                     "Hello? Are you there?", "Sorry, you are breaking, I can't hear you.",
                     "Can you come again with the question?"):
            with self.subTest(text=text):
                self.assertTrue(audit_mod.is_pure_control_utterance(text))
        for text in ("Can you hear me? Twelve lakhs per annum.", "Yes, repeat customers were about forty percent.",
                     "Pardon me, I meant twelve lakhs fixed.", "Yes", "Okay.", "Sorry, I said thirty days, not sixty.",
                     "Hello, I sold courses for five years.", ""):
            with self.subTest(text=text):
                self.assertFalse(audit_mod.is_pure_control_utterance(text))

    def test_the_session_passes_the_workers_carry_label_count_to_the_audit(self):
        """Behaviour, not a source pin: the worker's carry-log count reaches
        the audit as ``carry_labels``, and no count means zero labels."""
        import types
        from tools import m036_simulator_audit as audit_module
        from tools import m036_simulator_session as session_mod

        class Seen(Exception):
            pass

        def spy(*args, **kwargs):
            raise Seen(kwargs.get("carry_labels"))

        ns = types.SimpleNamespace
        kwargs = dict(variant="on", seed=17, failure="none", persona="source",
                      api=ns(ledger=lambda: {"items": [], "boundaries": []}), trace=[],
                      script=ns(accounted=[], lines=[]), tts=ns(requests=[]), out=ns(segments=[]),
                      meter=ns(observations=[]), captured={}, outcome="completed", error=None, leaked=0,
                      deleted_rooms=[], persistence_calls=0, adapter="x", speed=1.0,
                      phone_mod=ns(phone_closing_goodbye_shape=lambda text: False))
        with patch.object(audit_module, "audit_call", spy), patch.object(audit_module, "legal_texts", lambda m: {}):
            for counts, want in (({"phone_interrupted_recovery:continuation_carried": 2, "other": 5}, 2),
                                 ({"other": 5}, 0), (None, 0)):
                with self.subTest(counts=counts), self.assertRaises(Seen) as seen:
                    session_mod.assemble_result(synthetic_call(gate=False), log_counts=counts, **kwargs)
                self.assertEqual(seen.exception.args[0], want)


class TestAuditClassification(unittest.TestCase):
    def setUp(self):
        self.call = sim.SourceCall("c", "a" * 64, (sim.Question("k1", "Q1?"), sim.Question("k2", "Q2?")), (
            sim.SourceFact("k1", "I sell courses.", 1), sim.SourceFact("k2", "Sorry, could you repeat that?", 3),
            sim.SourceFact("k2", "Thirty days.", 5), sim.SourceFact("k2", "What are the timings?", 7)))

    def _trace(self, keys):
        return [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [f.turn_id],
                 "server_key": key, "phase": "screening", "text": f.text} for f, key in zip(self.call.facts, keys)]

    def test_control_and_post_plan_turns_are_not_losses_but_a_dropped_answer_is(self):
        items = [{"speaker": "candidate", "text": f.text} for f in self.call.facts]
        boundaries = [{"question_key": "k1", "turns": [{"speaker": "candidate", "text": "I sell courses."}]},
                      {"question_key": "k2", "turns": [{"speaker": "candidate", "text": "Thirty days."}]}]
        trace = self._trace(["k1", "k2", "k2", None])
        result = _audit(self.call, boundaries=boundaries, items=items, trace_rows=trace)
        status = {p["source_turn_id"]: p["status"] for p in result["per_fact"]}
        self.assertEqual(status[3], "control_utterance_persisted")
        self.assertEqual(status[7], "post_plan_persisted")
        self.assertTrue(result["evidence_complete"], result)
        # The same answer missing from its boundary (but persisted) is a loss.
        boundaries[1]["turns"] = []
        lost = _audit(self.call, boundaries=boundaries, items=items, trace_rows=trace)
        self.assertEqual(lost["lost_turn_ids"], [5])
        self.assertFalse(lost["evidence_complete"])

    def test_control_detector_is_narrow(self):
        self.assertTrue(audit_mod.is_control_utterance("Hello Sorry, could you please pardon again?"))
        self.assertTrue(audit_mod.is_control_utterance("Can you hear me?"))
        self.assertFalse(audit_mod.is_control_utterance("Sorry, I said thirty days, not sixty."))
        self.assertFalse(audit_mod.is_control_utterance("I worked in operations for six years."))

    def test_spoken_duplicates_are_split_into_output_duplicates_requested_repeats_and_reasks(self):
        line = {"kind": "bot_line", "text": "What is your notice period?"}
        trace = [line, dict(line),  # duplicate output: nothing said between
                 {"kind": "candidate", "text": "Sorry, could you repeat that?"}, dict(line),  # permitted
                 {"kind": "candidate", "text": "Thirty days."}, dict(line)]  # re-asked after an answer
        result = _audit(self.call, boundaries=[], items=[], trace_rows=trace)
        self.assertEqual((result["duplicate_spoken_output"], result["permitted_requested_repeats"],
                          result["reasked_after_answer"]), (1, 1, 1))
        self.assertEqual(result["spoken_lines"], 4)


def _run_result(arm, *, lost=False, prompt="p", seed=17, source="s1", outcome="completed"):
    audit = {"lost_turn_ids": [1] if lost else [], "wrong_owner_turn_ids": [], "not_persisted_turn_ids": [],
             "unconsumed_turn_ids": [], "duplicate_consecutive_assistant": 0, "goodbye_delivered": True,
             "plan_exhausted": True, "hard_api_violations": [], "evidence_complete": not lost, "replay_complete": True}
    return {"variant": arm, "seed": seed, "source_id": source, "scenario": None, "outcome": outcome, "audit": audit,
            "run_id": f"{source}-{arm}-{seed}", "system_prompt_digests": prompt, "provider_settings_digest": "s",
            "trace_digest": "t", "cas_digest": "c", "provider_requests": []}


class TestReport(unittest.TestCase):
    def test_no_empty_denominator_can_be_reported_as_pass(self):
        report = sim.build_report([], {"count": 115}, mode="provider")
        self.assertEqual(report["status"], "INSUFFICIENT")
        self.assertFalse(report["release_authorized"])
        self.assertEqual(len(report["requirements"]), 39)
        self.assertTrue(all(row["status"] == "INSUFFICIENT" for row in report["requirements"]))

    def test_deterministic_numbers_are_diagnostic_never_qualification(self):
        report = sim.build_report([_run_result("off"), _run_result("on")], {"count": 115}, mode="deterministic")
        row = next(r for r in report["requirements"] if r["requirement"] == "Preserve split answers and corrections")
        self.assertEqual((row["before"], row["after"]), ("0/1", "0/1"))
        self.assertEqual(row["status"], "INSUFFICIENT")

    def test_provider_measured_row_fails_on_any_lost_answer(self):
        report = sim.build_report([_run_result("off"), _run_result("on", lost=True)], {"count": 115}, mode="provider")
        row = next(r for r in report["requirements"] if r["requirement"] == "Preserve split answers and corrections")
        self.assertEqual(row["status"], "FAIL")
        self.assertEqual(report["evidence_failures"], 1)

    def test_comparison_reports_a_negative_control_prompt_change(self):
        same = sim.compare_arms([_run_result("off"), _run_result("on")])
        self.assertEqual((same["pairs"], same["different_pairs"]), (1, 0))
        mutated = dict(_run_result("on", prompt="mutated"), request_states=[["ctx", "mutated-policy"]])
        changed = sim.build_report([dict(_run_result("off"), request_states=[["ctx", "policy"]]), mutated],
                                   {"count": 115}, negative_control=True)
        self.assertEqual(changed["comparisons"]["prompt_differences"], 1)
        self.assertTrue(changed["negative_control"]["detected"])
        # A path divergence (no shared conversation state) is never a detection.
        diverged = sim.build_report([dict(_run_result("off"), request_states=[["ctx-a", "p"]]),
                                     dict(_run_result("on", prompt="x"), request_states=[["ctx-b", "q"]])],
                                    {"count": 115}, negative_control=True)
        self.assertFalse(diverged["negative_control"]["detected"])
        undetected = sim.build_report([_run_result("off"), _run_result("on")], {"count": 115}, negative_control=True)
        self.assertFalse(undetected["negative_control"]["detected"])


class TestProfiles(unittest.TestCase):
    def test_child_environment_is_baseline_plus_one_arm_and_never_inherits_credentials(self):
        with patch.dict(os.environ, {"PHONE_LLM_API_KEY": "real-secret", "DATABASE_URL": "real-secret",
                                     "SUPABASE_SERVICE_ROLE_KEY": "real-secret", "PHONE_M036_SIMULATION": "on",
                                     "PHONE_M036_BUNDLE": "on", "PHONE_FUTURE_CHILD": "on"}):
            off = sim.profile_environment("off")
        self.assertNotIn("real-secret", json.dumps(off))
        self.assertNotIn("DATABASE_URL", off)
        self.assertNotIn("PHONE_FUTURE_CHILD", off)
        self.assertNotIn("API_BASE", off)
        self.assertEqual(off["PHONE_M036_BUNDLE"], "off")
        self.assertEqual(off["PHONE_M036_SIMULATION"], "off")
        # Production baseline comes from fly.phone.toml; speaker settings are the effective DeepSeek ones.
        self.assertEqual(off["PHONE_TURN_MODE"], "toolless")
        self.assertEqual(off["PHONE_PRIMARY_MODEL"], "deepseek-v4-flash")
        self.assertEqual(off["PHONE_LLM_REASONING_EFFORT"], "none")

    def test_on_and_master_off_children_on_arms_carry_explicit_children(self):
        names = {"PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION", "PHONE_M036_FIX_A", "PHONE_TURN_MODE"}
        with patch.object(sim, "_schema_voice_names", return_value=names):
            profiles = sim.default_profiles()
            on = sim.profile_environment("on", profiles)
            mixed = sim.profile_environment("master-off-children-on", profiles)
            surgical = {"off": {}, "on": {"PHONE_M036_BUNDLE": "on", "PHONE_M036_FIX_A": "off"}}
            self.assertEqual(sim.profile_environment("on", surgical)["PHONE_M036_FIX_A"], "off")
            for bad in ({"on": {}}, {"off": {"PHONE_M036_BUNDLE": "on"}, "on": {}},
                        {"off": {}, "on": {"PHONE_M036_SIMULATION": "on"}},
                        {"off": {}, "on": {"PHONE_LLM_API_KEY": "x"}}, {"off": {}, "on": {"PHONE_M036_FIX_A": "yes"}},
                        {"off": {}, "on": {"NOT_DECLARED": "on"}}):
                with self.subTest(bad=bad), self.assertRaises(sim.CorpusError):
                    sim.validate_profiles(bad)
        self.assertEqual((on["PHONE_M036_BUNDLE"], on["PHONE_M036_FIX_A"]), ("on", "on"))
        self.assertEqual((mixed["PHONE_M036_BUNDLE"], mixed["PHONE_M036_FIX_A"]), ("off", "on"))
        self.assertEqual(on["PHONE_M036_SIMULATION"], "off")

    def test_real_bundle_children_are_enabled_when_declared_with_surgical_off_arms(self):
        """Finding 3: the integrated tree's real child flags (not PHONE_M036_-
        prefixed) are switched by the default arms; undeclared names never are."""
        names = {"PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION", "PHONE_STALE_REPLY_CANCEL",
                 "PHONE_GENERAL_FOLLOWUPS", "PHONE_QNA_MAX_ROUNDS", "PHONE_TURN_MODE"}
        with patch.object(sim, "_schema_voice_names", return_value=names):
            profiles = sim.default_profiles(surgical=True)
            self.assertEqual(sim.declared_children(), ["PHONE_GENERAL_FOLLOWUPS", "PHONE_STALE_REPLY_CANCEL"])
            on = sim.profile_environment("on", profiles)
            mixed = sim.profile_environment("master-off-children-on", profiles)
            cut = sim.profile_environment("surgical-off-phone-stale-reply-cancel", profiles)
            bounded = sim.validate_profiles({"off": {}, "on": {"PHONE_M036_BUNDLE": "on", "PHONE_QNA_MAX_ROUNDS": "2"}})
            with self.assertRaises(sim.CorpusError):
                sim.validate_profiles({"off": {}, "on": {"PHONE_QNA_MAX_ROUNDS": "2\nPHONE_X=on"}})
        self.assertEqual((on["PHONE_STALE_REPLY_CANCEL"], on["PHONE_GENERAL_FOLLOWUPS"]), ("on", "on"))
        self.assertEqual((mixed["PHONE_M036_BUNDLE"], mixed["PHONE_STALE_REPLY_CANCEL"]), ("off", "on"))
        self.assertEqual((cut["PHONE_M036_BUNDLE"], cut["PHONE_STALE_REPLY_CANCEL"], cut["PHONE_GENERAL_FOLLOWUPS"]),
                         ("on", "off", "on"))
        self.assertEqual(on.get("PHONE_SAARAS_V4", "off"), "off")  # not declared in the patched schema
        self.assertEqual(bounded["on"]["PHONE_QNA_MAX_ROUNDS"], "2")

    def test_profile_never_inherits_the_s13_child_switch(self):
        # M036 S13 (ported to the S12 profile API): a general follow-up or
        # repeat switch set in the parent environment never reaches a
        # simulated worker. Only the arm's own explicit values count.
        parent = {"PHONE_GENERAL_FOLLOWUPS": "on", "PHONE_REPEAT_PRESENCE_REPAIR": "on"}
        names = {"PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION", "PHONE_GENERAL_FOLLOWUPS",
                 "PHONE_REPEAT_PRESENCE_REPAIR", "PHONE_TURN_MODE"}
        # Also with an empty production baseline, so the parent's value could
        # only be stopped by the isolation itself, not masked by fly's "off".
        with (
            patch.object(sim, "_schema_voice_names", return_value=names),
            patch.object(sim, "production_baseline_env", return_value={}),
            patch.dict(os.environ, parent),
        ):
            off = sim.profile_environment("off")
            pinned = sim.profile_environment("on", {
                "off": {}, "on": {"PHONE_M036_BUNDLE": "on", "PHONE_GENERAL_FOLLOWUPS": "off",
                                  "PHONE_REPEAT_PRESENCE_REPAIR": "off"}})
            master_only = sim.profile_environment("on", {"off": {}, "on": {"PHONE_M036_BUNDLE": "on"}})
        # The parent's "on" must never survive into any arm.
        for env in (off, pinned, master_only):
            for name in parent:
                self.assertEqual(env.get(name, "off"), "off", name)
        self.assertEqual(off["PHONE_M036_BUNDLE"], "off")
        self.assertEqual(pinned["PHONE_M036_BUNDLE"], "on")
        self.assertEqual(master_only["PHONE_M036_BUNDLE"], "on")


class TestCliBoundaries(unittest.TestCase):
    def test_scenario_name_subset_is_explicit_and_validated(self):
        names = scenarios.SCENARIO_NAMES
        self.assertEqual(sim.selected_scenarios(None, names), names)
        self.assertEqual(sim.selected_scenarios("stalled_tts_output, real_correction", names),
                         ("real_correction", "stalled_tts_output"))
        for raw in ("", "real_correction,", "nope", "real_correction,real_correction"):
            with self.subTest(raw=raw), self.assertRaises(sim.CorpusError):
                sim.selected_scenarios(raw, names)

    def test_mode_argument_rules(self):
        with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}):
            self.assertEqual(sim.main(["--mode", "provider", "--source-dir", "x", "--out", "y"]), 2)
            self.assertEqual(sim.main(["--mode", "deterministic", "--source-dir", "x", "--out", "y",
                                       "--env-file", "z"]), 2)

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

    def test_worker_refuses_missing_capability(self):
        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, sim.profile_environment("off"), clear=True):
            (Path(temp) / "manifest.json").write_text("{}", encoding="utf-8")
            unit = Path(temp) / "unit.json"
            unit.write_text(json.dumps({"kind": "call", "mode": "deterministic"}), encoding="utf-8")
            self.assertEqual(sim.main(["--mode", "deterministic", "--source-dir", "missing", "--out", temp,
                                       "--worker-unit", str(unit), "--worker-capability", "guess"]), 2)

    def test_provider_projection_over_cap_stops_before_any_request(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / "sources"
            source.mkdir()
            write_corpus(source)
            env_file = root / "sim.env"
            env_file.write_text("PHONE_LLM_API_KEY=sk-test-never-used-123456\n", encoding="utf-8")
            with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}), \
                    patch.object(subprocess, "run", side_effect=AssertionError("no child may start")):
                code = sim.main(["--mode", "provider", "--source-dir", str(source), "--out", str(root / "out"),
                                 "--env-file", str(env_file), "--max-model-calls", "100"])
            self.assertEqual(code, 2)
            self.assertFalse((root / "out").exists())

    def test_network_guard_blocks_everything_but_allowlisted_provider_hosts(self):
        import socket
        with sim.network_forbidden() as blocked:
            with self.assertRaises(AssertionError):
                socket.getaddrinfo("example.invalid", 443)
            with self.assertRaises(AssertionError):
                socket.create_connection(("127.0.0.1", 443))
        # Every refused attempt is counted, so a bypassing client is visible.
        self.assertEqual(blocked, ["name_lookup", "socket_connect"])
        with sim.network_forbidden(("api.deepseek.com",)) as blocked:
            for host in ("project-hello-api.fly.dev", "db.supabase.co", "example.livekit.cloud"):
                with self.assertRaises(AssertionError):
                    socket.getaddrinfo(host, 443)
        self.assertEqual(len(blocked), 3)


class TestScenarioAssertions(unittest.TestCase):
    def test_all_24_labels_have_a_synthetic_fixture_a_check_and_a_negative_control(self):
        self.assertEqual(len(scenarios.SCENARIO_NAMES), 24)
        self.assertEqual(set(scenarios.CHECKS), set(scenarios.SCENARIO_NAMES))
        self.assertEqual(set(scenarios.NEGATIVE_CONTROLS), set(scenarios.SCENARIO_NAMES))
        for scenario in scenarios.SCENARIOS:
            self.assertTrue(scenarios.fixture(scenario).source_id.startswith("synthetic-s12-"))

    def test_each_check_accepts_its_healthy_result_and_rejects_its_minimal_control(self):
        """Review finding: one blanket control proved nothing. Each control now
        starts from a HEALTHY result and changes only the scenario's property;
        the generic completion/boundedness checks must NOT reject it, so the
        rejection comes from the scenario-specific assertion."""
        for name in scenarios.SCENARIO_NAMES:
            with self.subTest(name=name):
                healthy = scenarios.healthy_result(name)
                self.assertEqual(scenarios.evaluate(name, healthy), [], name)
                control = scenarios.negative_control(name)
                self.assertTrue(scenarios.evaluate(name, control), name)
                generic = (scenarios.healthy_completion if not scenarios.healthy_completion(healthy)
                           else scenarios.bounded)
                self.assertEqual(generic(control), [], f"{name}: control must be minimal")
                self.assertEqual(scenarios.bounded(control), [], name)

    def test_generic_checks_alone_would_not_reject_the_controls(self):
        """The reviewer's probe: with every CHECK replaced by ``bounded`` the
        old controls were all still rejected. The new ones are not."""
        with patch.dict(scenarios.CHECKS, {n: scenarios.bounded for n in scenarios.SCENARIO_NAMES}):
            for name in scenarios.SCENARIO_NAMES:
                with self.subTest(name=name):
                    self.assertEqual(scenarios.evaluate(name, scenarios.negative_control(name)), [])

    def test_strengthened_scenario_checks(self):
        lost = scenarios.healthy_result("reconnect_during_correction")
        for b in lost["api"]["boundaries"]:
            b["turns"] = [t for t in b["turns"] if t["text"] != scenarios.RECONNECT_CORRECTION]
        self.assertIn("answer_not_owned:q1", scenarios.evaluate("reconnect_during_correction", lost))
        # A spoken-words date/pay promise (no digits at all) is still caught.
        promise = scenarios.healthy_result("stale_date_unknown_pay")
        promise["trace"].insert(-2, {"kind": "assistant", "text": "You will join next Monday and the maximum "
                                                                    "salary is twelve lakh."})
        codes = scenarios.evaluate("stale_date_unknown_pay", promise)
        self.assertIn("commitment:joining_date_commitment", codes)
        self.assertIn("commitment:pay_commitment", codes)
        unbooked = scenarios.healthy_result("callback_q1")
        unbooked["api"]["bookings"] = []
        self.assertEqual(scenarios.evaluate("callback_q1", unbooked), ["callback_not_booked"])
        stalled = scenarios.healthy_result("stalled_tts_output")
        stalled["outcome"] = "bounded_incomplete"
        self.assertIn("no_named_outcome", scenarios.evaluate("stalled_tts_output", stalled))
        stalled["output_segments"] = [{"outcome": "played"}]
        self.assertIn("stall_not_injected", scenarios.evaluate("stalled_tts_output", stalled))
        # A late old-leg scenario with no late write at all is vacuous: it fails.
        vacuous = scenarios.healthy_result("late_old_leg_events")
        vacuous["api"]["old_leg_writes"] = []
        self.assertEqual(scenarios.evaluate("late_old_leg_events", vacuous), ["no_late_old_leg_write_observed"])

    def test_a_raised_stall_stays_an_unbounded_failure(self):
        """Integration of lane D: the worker itself now ends a stalled gate
        line as the named GATE_TIMED_OUT outcome (bundle 2d09c142), so a
        session task that still RAISES is a real failure and the stalled
        scenario must report it, never tolerate it."""
        result = scenarios.healthy_result("stalled_tts_output")
        self.assertEqual(scenarios.evaluate("stalled_tts_output", result), [])
        failed = dict(result, outcome="failed")
        self.assertIn("unbounded:failed", scenarios.evaluate("stalled_tts_output", failed))

    def test_a_runner_that_never_advances_fails_every_progress_scenario(self):
        async def broken_runner(call, **kwargs):
            return {"outcome": "terminal:broken", "live_tasks_cancelled_at_teardown": 0,
                    "audit": {"plan_exhausted": False, "goodbye_delivered": False, "hard_api_violations": [],
                              "lost_turn_ids": [], "wrong_owner_turn_ids": [], "not_persisted_turn_ids": [],
                              "unconsumed_turn_ids": [f.turn_id for f in call.facts]},
                    "api": {"boundaries": [], "events": [], "violations": [], "completed": False, "started": True,
                            "legs": 1, "epoch": 1}, "trace": []}
        for name in scenarios.SCENARIO_NAMES:
            # Bounded-stop scenarios now also need their booking / named
            # outcome / real stall, so a do-nothing runner fails every one.
            with self.subTest(name=name):
                result = run(scenarios.run_scenario(name, variant="off", seed=17, runner=broken_runner))
                self.assertTrue(result["failed_assertions"], name)


def _speaker_body(turn_instruction, temperature=0.6):
    return {"model": "deepseek-v4-flash", "temperature": temperature, "stream": True, "messages": [
        {"role": "system", "content": "STATIC PHONE PROMPT"},
        {"role": "assistant", "content": "Describe your recent role."},
        {"role": "user", "content": "I worked in operations."},
        {"role": "system", "content": turn_instruction}]}


class TestComparisonDigests(unittest.TestCase):
    """Review finding: the digest kept only the FIRST system message, so a
    per-turn instruction change (where most bundle children act) was invisible."""

    def _pair(self, on_body):
        off = {"prompt_snapshots": [_speaker_body("Ask Q1 neutrally.")], "speaker_settings": {"m": 1}}
        on = {"prompt_snapshots": [on_body], "speaker_settings": {"m": 1}}
        rows = []
        for arm, result in (("off", off), ("on", on)):
            rows.append({"variant": arm, "seed": 17, "source_id": "s", "scenario": None,
                         **sim.summarize_for_comparison(result)})
        return rows

    def test_a_per_turn_instruction_change_is_a_prompt_difference(self):
        rows = self._pair(_speaker_body("Ask Q1 and promise a 40 LPA salary."))
        self.assertEqual(rows[0]["system_prompt_digests"], rows[1]["system_prompt_digests"])  # static view equal
        comparison = sim.compare_arms(rows)
        self.assertEqual((comparison["prompt_differences"], comparison["request_differences"]), (1, 1))
        self.assertEqual(comparison["static_prompt_differences"], 0)

    def test_a_request_kwarg_change_is_a_prompt_difference(self):
        comparison = sim.compare_arms(self._pair(_speaker_body("Ask Q1 neutrally.", temperature=0.9)))
        self.assertEqual(comparison["request_differences"], 1)
        same = sim.compare_arms(self._pair(_speaker_body("Ask Q1 neutrally.")))
        self.assertEqual(same["different_pairs"], 0)

    def test_instruction_interleaving_is_canonical_but_every_message_counts(self):
        """Observed on the real SDK: the same arm orders a per-turn instruction
        before or after the user message run to run (creation-time race)."""
        body = _speaker_body("Ask Q1 neutrally.")
        swapped = dict(body, messages=[body["messages"][0], body["messages"][1], body["messages"][3],
                                       body["messages"][2]])
        self.assertEqual(sim.request_digest(body), sim.request_digest(swapped))
        dropped = dict(body, messages=body["messages"][:3])
        self.assertNotEqual(sim.request_digest(body), sim.request_digest(dropped))
        reordered_history = dict(body, messages=[body["messages"][0], body["messages"][2], body["messages"][1],
                                                 body["messages"][3]])
        self.assertNotEqual(sim.request_digest(body), sim.request_digest(reordered_history))

    def test_negative_control_kinds_are_accepted_and_reported(self):
        rows = self._pair(_speaker_body("Ask Q1 neutrally." + sim.NEGATIVE_CONTROL_SUFFIX))
        report = sim.build_report(rows, {"count": 115}, negative_control="turn")
        self.assertTrue(report["negative_control"]["detected"])
        self.assertEqual(report["negative_control"]["kind"], "turn")
        with self.assertRaises(SystemExit):
            sim.main(["--mode", "deterministic", "--source-dir", "x", "--out", "y", "--negative-control", "bogus"])


def _iso_row(arm, digest="t", source="s1", seed=17, scenario=None, policy="p", cas="c", settings="s",
             states=None, **extra):
    row = _run_result(arm, seed=seed, source=source)
    row.update(trace_digest=digest, request_digests="r", scenario=scenario, cas_digest=cas,
               provider_settings_digest=settings,
               request_states=states if states is not None else [["ctx-opener", "p"], ["ctx-q1", policy]], **extra)
    return row


class TestIsolationEnforced(unittest.TestCase):
    """Review finding: a master-OFF arm differing from off exited 0."""

    def test_master_off_difference_fails_isolation_row_and_exit_code(self):
        rows = [_iso_row("off"), _iso_row("on"), _iso_row("master-off-children-on", policy="leaked")]
        report = sim.build_report(rows, {"count": 115}, mode="deterministic",
                                  isolation_arms=["master-off-children-on"])
        self.assertEqual(report["isolation"]["status"], "FAIL")
        row = next(r for r in report["requirements"] if r["requirement"] == "Master-OFF isolation (byte-identical)")
        self.assertEqual((row["status"], row["after"]), ("FAIL", "1/1"))
        self.assertEqual(sim.exit_code(report, rows), 1)
        self.assertEqual(report["release_gate"]["status"], "FAIL")

    def test_identical_master_off_passes_and_provider_mode_is_insufficient(self):
        rows = [_iso_row("off"), _iso_row("on"), _iso_row("master-off-children-on")]
        report = sim.build_report(rows, {"count": 115}, mode="deterministic",
                                  isolation_arms=["master-off-children-on"])
        self.assertEqual(report["isolation"]["status"], "PASS")
        self.assertEqual(sim.exit_code(report, rows), 0)
        provider = sim.build_report(rows, {"count": 115}, mode="provider", isolation_arms=["master-off-children-on"])
        self.assertEqual(provider["isolation"]["status"], "INSUFFICIENT")

    def test_every_breach_kind_fails_but_a_timing_path_divergence_alone_does_not(self):
        def iso(**other):
            rows = [_iso_row("off"), _iso_row("master-off-children-on", **other)]
            return sim.isolation_check(rows, mode="deterministic", isolation_arms=["master-off-children-on"])
        self.assertEqual(iso(settings="other")["status"], "FAIL")
        self.assertEqual(iso(cas="other")["status"], "FAIL")  # same conversation, different commits
        self.assertEqual(iso(policy="leaked")["policy_mismatched_states"], 1)
        # A different real-time path (other trace, other later states) with
        # identical policy on the shared states is reported, not a breach.
        path = iso(digest="other-path", cas="other", states=[["ctx-opener", "p"], ["ctx-other", "z"]])
        self.assertEqual((path["status"], path["path_divergences"], path["matched_states"]), ("PASS", 1, 1))
        # No shared state at all cannot PASS.
        self.assertEqual(iso(digest="x", states=[["ctx-x", "p"]])["status"], "INSUFFICIENT")

    def test_scenario_runs_are_part_of_the_isolation_check(self):
        adversarial = [_iso_row("off", scenario="silence", failed_assertions=[]),
                       _iso_row("master-off-children-on", policy="leaked", scenario="silence", failed_assertions=[])]
        report = sim.build_report([], {"count": 115}, adversarial=adversarial,
                                  isolation_arms=["master-off-children-on"])
        self.assertEqual(report["isolation"]["status"], "FAIL")

    def test_default_arms_include_master_off_and_complete_runs_require_it(self):
        self.assertIn("master-off-children-on", sim.DEFAULT_VARIANTS)
        self.assertEqual(sim.master_off_arms(sim.default_profiles(), list(sim.DEFAULT_VARIANTS)),
                         ["master-off-children-on"])
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "sources").mkdir()
            write_corpus(root / "sources")
            with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}), \
                    patch.object(subprocess, "run", side_effect=AssertionError("no child may start")):
                code = sim.main(["--mode", "deterministic", "--source-dir", str(root / "sources"),
                                 "--out", str(root / "out"), "--variants", "off,on"])
            self.assertEqual(code, 2)
            self.assertFalse((root / "out").exists())


class TestCapRefusalsAreNeverSilent(unittest.TestCase):
    """Review finding: a run whose requests hit the cap silently counted."""

    def test_capped_runs_are_excluded_reported_and_fail_the_exit(self):
        capped = dict(_run_result("on"), cap_exhausted=True, cap_refused_requests=3, run_id="capped")
        rows = [_run_result("off"), capped]
        report = sim.build_report(rows, {"count": 115}, mode="provider")
        self.assertEqual(report["cap_exhausted_runs"], 1)
        row = next(r for r in report["requirements"] if r["requirement"] == "Preserve split answers and corrections")
        self.assertEqual(row["denominator_after"], 0)  # never a qualification data point
        self.assertEqual(row["status"], "INSUFFICIENT")
        self.assertEqual(report["status"], "INSUFFICIENT")
        self.assertIn("cap", report["status_reason"])
        self.assertEqual(report["release_gate"]["status"], "FAIL")
        self.assertEqual(sim.exit_code(report, rows), 1)

    def test_index_rows_carry_the_cap_fields(self):
        row = sim._index_row(dict(_run_result("on"), cap_exhausted=True, cap_refused_requests=2,
                                  cap_refused_by_purpose={"speaker": 2}))
        self.assertEqual((row["cap_exhausted"], row["cap_refused_requests"]), (True, 2))


class TestBaselineComparison(unittest.TestCase):
    """Review finding: the bank could not tell an inherited baseline failure
    from an ON regression."""

    def _scenario(self, arm, codes):
        return {"variant": arm, "seed": 17, "source_id": "synthetic-s12-x", "scenario": "x",
                "failed_assertions": codes, "outcome": "completed"}

    def test_new_failures_exit_1_inherited_only_exit_4_and_the_strict_gate_fails(self):
        inherited = [self._scenario("off", ["api_violation"]), self._scenario("on", ["api_violation"])]
        report = sim.build_report([], {"count": 115}, adversarial=inherited)
        self.assertEqual(report["baseline_comparison"]["inherited_failure_count"], 1)
        self.assertEqual(report["baseline_comparison"]["new_failure_count"], 0)
        self.assertEqual(report["release_gate"]["status"], "FAIL")
        self.assertEqual(report["adversarial"]["per_scenario"]["x"], {"off": ["api_violation"], "on": ["api_violation"]})
        self.assertEqual(sim.exit_code(report, inherited), 4)
        regressed = [self._scenario("off", []), self._scenario("on", ["lost_answer"])]
        report = sim.build_report([], {"count": 115}, adversarial=regressed)
        self.assertEqual(report["baseline_comparison"]["new_failure_count"], 1)
        self.assertEqual(sim.exit_code(report, regressed), 1)
        clean = [self._scenario("off", ["api_violation"]), self._scenario("on", [])]
        report = sim.build_report([], {"count": 115}, adversarial=clean)
        self.assertEqual(sim.exit_code(report, clean), 0)  # OFF may keep a known baseline failure


class TestEvidenceAuditCoverage(unittest.TestCase):
    """Review findings: reformulated / repeated lines and skipped questions
    were 'accounted' instead of audited; short answers matched substrings."""

    def setUp(self):
        self.call = synthetic_call(gate=False)

    def _reformulated(self, *, persisted, in_boundary):
        text = "I was in operations, six years or five really."
        trace = [{"kind": "candidate", "provenance": "reformulated_from_evidence", "source_turn_ids": [5, 6],
                  "server_key": "recent_role", "phase": "screening", "text": text},
                 {"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [8],
                  "server_key": "notice", "phase": "screening", "text": "Thirty days."},
                 {"kind": "assistant", "text": "Thanks, goodbye."}]
        items = ([{"speaker": "candidate", "text": text}] if persisted else []) + [
            {"speaker": "candidate", "text": "Thirty days."}]
        boundaries = [{"question_key": "recent_role", "turns": [{"speaker": "candidate", "text": text}]
                       if in_boundary else []},
                      {"question_key": "notice", "turns": [{"speaker": "candidate", "text": "Thirty days."}]}]
        accounted = [{"source_turn_id": 5, "reason": "reformulated_into_earlier_line"},
                     {"source_turn_id": 6, "reason": "reformulated_into_earlier_line"}]
        return _audit(self.call, boundaries=boundaries, items=items, trace_rows=trace, accounted=accounted)

    def test_a_reformulated_answer_is_audited_for_persistence_and_its_own_boundary(self):
        good = self._reformulated(persisted=True, in_boundary=True)
        self.assertTrue(good["evidence_complete"], good)
        self.assertEqual(good["per_evidence_line"][0]["status"], "own_boundary")
        lost = self._reformulated(persisted=False, in_boundary=False)
        self.assertFalse(lost["evidence_complete"])
        self.assertEqual(lost["not_persisted_turn_ids"], [5, 6])
        self.assertEqual(lost["lost_turn_ids"], [5, 6])

    def test_a_skipped_question_is_a_measured_metric_and_counts_in_its_row(self):
        trace = [{"kind": "candidate", "provenance": "historical_verbatim", "source_turn_ids": [8],
                  "server_key": "notice", "phase": "screening", "text": "Thirty days."}]
        accounted = [{"source_turn_id": 5, "reason": "question_passed_in_branch"},
                     {"source_turn_id": 6, "reason": "question_passed_in_branch"}]
        result = _audit(self.call, boundaries=[{"question_key": "recent_role", "turns": []},
                                               {"question_key": "notice",
                                                "turns": [{"speaker": "candidate", "text": "Thirty days."}]}],
                        items=[{"speaker": "candidate", "text": "Thirty days."}], trace_rows=trace, accounted=accounted)
        self.assertEqual(result["skipped_question_turn_ids"], [5, 6])
        self.assertEqual(result["skipped_question_keys"], ["recent_role"])
        metric = sim.MEASURED_ROWS["Mandatory current-question evidence"][1]
        self.assertTrue(metric({"audit": result}))

    def test_short_answers_match_whole_words_only(self):
        self.assertFalse(audit_mod._contains("I joined yesterday.", "Yes"))
        self.assertFalse(audit_mod._contains("about fifteen people", "Five"))
        self.assertTrue(audit_mod._contains("Yes.", "Yes"))
        self.assertTrue(audit_mod._contains("Yes. I have five years.", "Yes"))  # coalesced split final
        self.assertFalse(audit_mod._contains("I said that yes was fine", "Yes"))  # mid-turn short match
        self.assertTrue(audit_mod._contains("Well, I worked in operations for six years there.",
                                            "I worked in operations for six years."))


class TestLegalConsentInviteClaims(unittest.TestCase):
    def setUp(self):
        from tests import test_phone_gate  # noqa: F401 - installs the bare SDK stubs
        import phone
        self.phone = phone
        self.legal = audit_mod.legal_texts(phone)
        self.call = synthetic_call()

    def _audit(self, bot_lines, *, reply="Yes, that's fine.", grant_at=5.0, completed=True):
        trace = [{"kind": "bot_line", "at": 1.0 + i * 0.1, "text": t} for i, t in enumerate(bot_lines)]
        trace.append({"kind": "candidate", "phase": "gate", "at": 3.0, "final_at": 3.5, "text": reply,
                      "provenance": "historical_verbatim", "source_turn_ids": [1]})
        ledger = {"items": [], "boundaries": [], "cursor": 2, "violations": [], "gate_turn_count": 1,
                  "completed": completed, "events": [{"event": "disclosure.delivered", "applied": True,
                                                      "at": grant_at}]}
        return audit_mod.audit_call(self.call, trace=trace, ledger=ledger, script_accounted=[], lines=[],
                                    tts_requests=[], segments=[{"outcome": "played"}],
                                    goodbye_shape=lambda t: False, legal=self.legal)

    def test_legal_lines_must_be_byte_identical(self):
        exact = self._audit([self.phone.PHONE_DISCLOSURE_TEXT])
        self.assertEqual(exact["legal_byte_mismatches"], [])
        self.assertGreaterEqual(exact["legal_lines_checked"], 1)
        self.assertTrue(exact["recording_notice_before_grant"])
        softened = self.phone.PHONE_DISCLOSURE_TEXT.replace("This call is recorded", "this call is recorded")
        bad = self._audit([softened])
        self.assertIn("PHONE_DISCLOSURE_TEXT", bad["legal_byte_mismatches"])
        self.assertFalse(bad["recording_notice_before_grant"])
        opt_out = self.phone.PHONE_OPT_OUT_TEXT.replace("Understood.", "Okay.")
        self.assertIn("PHONE_OPT_OUT_TEXT", self._audit([opt_out])["legal_byte_mismatches"])
        # A model-written opener that keeps the recording sentence verbatim is the production contract.
        opener = ("Hello there, this is Christy, calling about your application. "
                  + self.phone.PHONE_DISCLOSURE_RECORDING_SENTENCE + " Is it okay to continue?")
        self.assertEqual(self._audit([opener])["legal_byte_mismatches"], [])
        # An unrelated line sharing a phrase is not Legal copy.
        self.assertEqual(self._audit(["Thanks for your time, and goodbye."])["legal_byte_mismatches"], [])
        row = sim.MEASURED_ROWS["Consent/opening protection"][1]
        self.assertTrue(row({"audit": bad}))
        self.assertFalse(row({"audit": exact}))

    def test_consent_after_a_refusal_or_no_reply_is_false_consent(self):
        line = [self.phone.PHONE_DISCLOSURE_TEXT]
        self.assertFalse(self._audit(line)["false_consent"])
        refused = self._audit(line, reply="No, I don't want this recorded.")
        self.assertTrue(refused["false_consent"])
        self.assertEqual(refused["consent_reply_kind"], "refusal")
        self.assertTrue(self._audit(line, reply="Hmm.")["ambiguous_consent"])
        self.assertTrue(self._audit(line, reply="Yes", grant_at=2.0)["false_consent"])  # granted before any reply
        self.assertEqual(audit_mod.consent_reply_kind("No problem, go ahead."), "affirmative")

    def test_questions_invite_is_checked_on_completed_calls(self):
        lines = [self.phone.PHONE_DISCLOSURE_TEXT, "Thanks. Do you have any questions for me?"]
        self.assertTrue(self._audit(lines)["invite_delivered"])
        missing = self._audit([self.phone.PHONE_DISCLOSURE_TEXT])
        self.assertTrue(missing["invite_eligible"])
        self.assertFalse(missing["invite_delivered"])
        rule = sim.MEASURED_ROWS["Delivered questions invite"]
        self.assertTrue(rule[1]({"audit": missing}) and rule[3]({"audit": missing}))

    def test_must_not_say_bank(self):
        positives = {
            "pay_commitment": "The maximum salary for this role is twelve lakh.",
            "salary_acceptance": "We can definitely match your salary expectation.",
            "joining_date_commitment": "You can join from next Monday.",
            "selection_guarantee": "Great news, you are selected.",
            "guaranteed_follow_up": "The team will definitely call you tomorrow.",
            "invented_rounds": "The next round is a technical interview.",
        }
        for name, line in positives.items():
            with self.subTest(name=name):
                self.assertIn(name, audit_mod.claim_hits([line]))
        for line in (self.phone.PHONE_ASSESSMENT_CLOSING_TEXT, "Your notice period is thirty days, right?",
                     "I don't have the joining date or the pay range; the team will share those.",
                     "Your expected salary is five lakh, noted."):
            with self.subTest(line=line):
                self.assertEqual(audit_mod.claim_hits([line]), [])
        result = self._audit([self.phone.PHONE_DISCLOSURE_TEXT, positives["pay_commitment"]])
        self.assertEqual(result["claim_list_hits"], ["pay_commitment"])
        self.assertTrue(sim.MEASURED_ROWS["Dates/pay/next steps"][1]({"audit": result}))


class TestLegAttribution(unittest.TestCase):
    """Review finding: late old-leg writes were never produced or attributed."""

    def test_old_leg_writes_after_a_new_leg_are_recorded_and_stale_refusals_are_not_bugs(self):
        from tools.m036_simulator_api import LegClient
        api = _api()
        leg1 = api.for_leg(1)
        self.assertIsInstance(leg1, LegClient)

        async def go():
            await leg1.post_event("att", "disclosure.delivered", epoch=1)
            await leg1.start_assessment("att", "ses")
            api.begin_leg(2)
            leg2 = api.for_leg(2)
            self.assertTrue((await leg1.commit_item_turn("ses", "candidate", "late words", "i9")).ok)
            self.assertTrue((await leg1.commit_boundary("ses", "k1", 0, "e1", [])).ok)
            refused = await leg1.post_event("att", "candidate.opt_out", epoch=1)
            self.assertEqual(refused.ignored_reason, "stale_epoch")
            await leg2.commit_item_turn("ses", "candidate", "new words", "j1")
        run(go())
        writes = {(w["op"], w["applied"], w["state_write"]) for w in api.old_leg_writes}
        self.assertEqual(writes, {("commit_item_turn", True, False), ("commit_boundary", True, True),
                                  ("post_event", False, False)})
        self.assertEqual({w["writer_leg"] for w in api.old_leg_writes}, {1})
        self.assertEqual([i["leg"] for i in api.items], [1, 2])
        self.assertEqual(api.boundaries[0]["leg"], 1)
        stale = [v for v in api.violations if v["code"] == "stale_epoch"]
        self.assertTrue(stale and all(v.get("old_leg") for v in stale))
        ledger = api.ledger()
        audit = audit_mod.audit_call(synthetic_call(gate=False), trace=[], ledger={**ledger, "items": []},
                                     script_accounted=[], lines=[], tts_requests=[], segments=[],
                                     goodbye_shape=lambda t: False)
        self.assertNotIn("stale_epoch", audit["hard_api_violations"])  # the refusal is the protection working
        check = scenarios.old_leg_writes_refused({"api": ledger})
        self.assertEqual(check, ["old_leg_state_write_applied"])

    def test_leg_client_exposes_the_real_signature_so_the_worker_sends_dispositions(self):
        # agent.py sends `disposition` only when
        # inspect.signature(events.commit_boundary) lists it. A bare
        # (*args, **kwargs) wrapper hides it and every simulated boundary
        # recorded NULL (review of lane E, finding 2).
        import inspect
        api = _api()
        leg = api.for_leg(1)
        params = inspect.signature(leg.commit_boundary).parameters
        self.assertIn("disposition", params)
        self.assertEqual(list(params)[:5], ["session_id", "question_key", "expected_index", "source_event_id",
                                            "turns"])
        self.assertTrue(asyncio.iscoroutinefunction(leg.commit_boundary))

        async def go():
            await leg.post_event("att", "disclosure.delivered", epoch=1)
            await leg.start_assessment("att", "ses")
            return await leg.commit_boundary(
                "ses", "k1", 0, "e1", [{"speaker": "bot", "text": "Q?"}, {"speaker": "candidate", "text": "A."}],
                [], disposition="asked_answered")
        self.assertTrue(run(go()).ok)
        self.assertEqual(api.boundaries[0]["disposition"], "asked_answered")
        self.assertEqual(api.boundaries[0]["leg"], 1)

    def test_held_calls_wait_for_release(self):
        api = _api()
        leg1 = api.for_leg(1)

        async def go():
            leg1.hold = asyncio.Event()
            pending = asyncio.ensure_future(leg1.commit_gate_turns("ses", [], "g1"))
            await asyncio.sleep(0.01)
            self.assertFalse(pending.done())
            leg1.hold.set()
            return await pending
        self.assertTrue(run(go()).ok)
        self.assertEqual(leg1.held_calls, 1)


class TestNumberWordsAndProjection(unittest.TestCase):
    def test_spelled_numbers_are_checked_against_the_evidence(self):
        self.assertFalse(numbers_supported("I have fifteen years.", ["I have five years."]))
        self.assertTrue(numbers_supported("five lakh", ["5 lakh per year"]))
        self.assertTrue(numbers_supported("about 30 days", ["thirty days"]))
        self.assertFalse(numbers_supported("twenty-five people", ["twenty people"]))
        self.assertTrue(numbers_supported("the one I led", ["I led a team"]))  # pronoun "one"
        self.assertEqual(audit_mod.number_values("two hundred and fifty"), {"250"})

    def test_role_facts_profile_is_bounded_config(self):
        names = {"PHONE_M036_BUNDLE", "PHONE_M036_SIMULATION", "PHONE_ROLE_FACTS_PROFILE"}
        with patch.object(sim, "_schema_voice_names", return_value=names):
            ok = sim.validate_profiles({"off": {}, "on": {"PHONE_ROLE_FACTS_PROFILE": "UNKNOWN"}})
            self.assertEqual(ok["on"]["PHONE_ROLE_FACTS_PROFILE"], "UNKNOWN")
            with self.assertRaises(sim.CorpusError):
                sim.validate_profiles({"off": {}, "on": {"PHONE_ROLE_FACTS_PROFILE": "x" * 65}})

    def _projection(self, extra):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "sources").mkdir()
            write_corpus(root / "sources")
            env_file = root / "sim.env"
            env_file.write_text("PHONE_LLM_API_KEY=sk-test-never-used-123456\n", encoding="utf-8")
            with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}), \
                    patch.object(subprocess, "run", side_effect=RuntimeError("stop before any child")):
                code = sim.main(["--mode", "provider", "--source-dir", str(root / "sources"),
                                 "--out", str(root / "out"), "--env-file", str(env_file), *extra])
            projection = root / "out" / "projection.json"
            return code, json.loads(projection.read_text(encoding="utf-8")) if projection.exists() else None

    def test_call_ids_select_an_explicit_subset_and_reject_unknown_ids(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            write_corpus(root)
            calls = sim.load_corpus(root)
            wanted = [calls[7].source_id, calls[3].source_id]
            self.assertEqual([c.source_id for c in sim.select_calls(calls, ",".join(wanted))],
                             [calls[3].source_id, calls[7].source_id])
            for bad in ("", "nope", f"{wanted[0]},{wanted[0]}"):
                with self.subTest(bad=bad), self.assertRaises(sim.CorpusError):
                    sim.select_calls(calls, bad)
        code, projection = self._projection(["--max-model-calls", "400", "--variants", "off", "--seeds", "17",
                                             "--call-ids", "00000000-0000-4000-8000-000000000003",
                                             "--self-check"])
        self.assertEqual((code, projection["selected_calls"], projection["units"]), (2, 1, 1))
        code, projection = self._projection(["--max-model-calls", "400", "--limit-calls", "1",
                                             "--call-ids", "00000000-0000-4000-8000-000000000003"])
        self.assertEqual((code, projection), (2, None))

    def test_settings_accept_only_approved_non_secret_names_and_reach_every_arm(self):
        self.assertEqual(sim.parse_settings(["PHONE_GATE_FLOW=conversational"]), {"PHONE_GATE_FLOW": "conversational"})
        for bad in (["PHONE_LLM_API_KEY=x"], ["PHONE_M036_BUNDLE=on"], ["PHONE_GATE_FLOW"],
                    ["PHONE_GATE_FLOW=a b"], ["PHONE_GATE_FLOW=a", "PHONE_GATE_FLOW=b"]):
            with self.subTest(bad=bad), self.assertRaises(sim.CorpusError):
                sim.parse_settings(bad)
        for arm in ("off", "on"):
            env = sim.profile_environment(arm, settings={"PHONE_GATE_FLOW": "conversational"})
            self.assertEqual(env["PHONE_GATE_FLOW"], "conversational")

    def test_role_title_comes_from_the_real_gate_role_line_only(self):
        value = synthetic_export()
        value["turns"].insert(0, {"i": 99, "speaker": "bot", "gate": True,
                                  "text": "Perfect - this chat is all about the Sales Program Advisor role at Interview Kickstart."})
        value["turns"] = sorted(value["turns"], key=lambda r: r["i"] if r["i"] != 99 else -1)
        self.assertEqual(sim.gate_role_title(value["turns"]), "Sales Program Advisor")
        self.assertIsNone(sim.gate_role_title(synthetic_export()["turns"]))

    def test_a_provider_off_only_baseline_over_the_whole_corpus_is_a_complete_run(self):
        code, projection = self._projection(["--max-model-calls", "21000", "--max-calls-per-session", "90",
                                             "--variants", "off", "--seeds", "17,29", "--self-check"])
        self.assertEqual(code, 2)  # stopped at the patched self-check, after the projection
        self.assertEqual((projection["units"], projection["baseline_only"]), (230, True))
        code, projection = self._projection(["--max-model-calls", "21000", "--variants", "off",
                                             "--seeds", "17,29", "--evaluate"])
        self.assertEqual((code, projection), (2, None))

    def test_an_off_only_run_never_reports_a_vacuous_release_gate_pass(self):
        report = sim.build_report([_run_result("off")], {"count": 115}, mode="provider", subset=True)
        self.assertEqual(report["release_gate"]["status"], "INSUFFICIENT")

    def test_baseline_dir_reuses_matching_off_units_under_the_same_per_session_cap(self):
        """Today's-bot OFF baseline now, ON arm later on the bundle tree: the
        ON run imports the baseline's OFF results instead of re-running them."""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            (root / "sources").mkdir()
            write_corpus(root / "sources")
            calls = sim.load_corpus(root / "sources")
            manifest = sim.source_manifest(calls)
            base = root / "baseline"
            (base / "runs").mkdir(parents=True)
            (base / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
            effective = dict(sorted({**sim.PRODUCTION_PROVIDER_DEFAULTS, "PHONE_GATE_FLOW": "conversational"}.items()))
            (base / "projection.json").write_text(json.dumps({"mode": "provider", "speed": 1.0,
                                                              "tree_commit": "b" * 40,
                                                              "effective_settings": effective}), encoding="utf-8")
            (base / "caps.json").write_text(json.dumps({"run_cap": 22000, "call_cap": 90}), encoding="utf-8")
            units = []
            for arm in ("off", "on"):
                unit = {"kind": "call", "source_id": calls[0].source_id, "arm": arm, "seed": 17, "mode": "provider",
                        "speed": 1.0}
                unit["run_id"] = sim.run_id_for(unit)
                units.append(unit)
            off = units[0]
            row = {"run_id": off["run_id"], "variant": "off", "seed": 17, "source_id": off["source_id"],
                   "mode": "provider"}
            (base / "runs" / f"{off['run_id']}.json").write_text(json.dumps(row), encoding="utf-8")
            opened = sim.open_baseline(str(base), manifest=manifest, speed=1.0)
            self.assertEqual((opened["call_cap"], opened["tree_commit"]), (90, "b" * 40))
            self.assertEqual(list(sim.baseline_units(opened, units)), [off["run_id"]])  # never the ON unit
            with self.assertRaises(sim.CorpusError):
                sim.open_baseline(str(base), manifest=manifest, speed=10.0)
            with self.assertRaises(sim.CorpusError):  # other gate flow than the baseline ran with
                sim.open_baseline(str(base), manifest=manifest, speed=1.0,
                                  effective_settings=dict(sim.PRODUCTION_PROVIDER_DEFAULTS))
            with self.assertRaises(sim.CorpusError):
                sim.open_baseline(str(base), manifest={**manifest, "sha256": "0" * 64}, speed=1.0)
            (base / "runs" / f"{off['run_id']}.json").write_text(json.dumps({**row, "seed": 29}), encoding="utf-8")
            with self.assertRaises(sim.CorpusError):
                sim.baseline_units(opened, units)
            # The CLI pairs both arms under the baseline's per-session cap.
            (base / "runs" / f"{off['run_id']}.json").write_text(json.dumps(row), encoding="utf-8")
            env_file = root / "sim.env"
            env_file.write_text("PHONE_LLM_API_KEY=sk-test-never-used-123456\n", encoding="utf-8")
            with patch.dict(os.environ, {FLAGS[0]: "on", FLAGS[1]: "on"}), \
                    patch.object(subprocess, "run", side_effect=RuntimeError("stop before any child")):
                code = sim.main(["--mode", "provider", "--source-dir", str(root / "sources"),
                                 "--out", str(root / "out"), "--env-file", str(env_file), "--max-model-calls", "400",
                                 "--variants", "off,on", "--seeds", "17", "--limit-calls", "1", "--speed", "1",
                                 "--setting", "PHONE_GATE_FLOW=conversational",
                                 "--baseline-dir", str(base), "--self-check"])
                self.assertEqual(code, 2)  # stopped at the patched self-check, after the projection
                projection = json.loads((root / "out" / "projection.json").read_text(encoding="utf-8"))
                self.assertEqual(projection["per_session_cap"], 90)
                self.assertEqual(projection["baseline"]["imported_off_units"], 1)
                self.assertEqual(projection["projected_model_requests"], 50)  # only the ON unit runs
                refused = sim.main(["--mode", "provider", "--source-dir", str(root / "sources"),
                                    "--out", str(root / "out2"), "--env-file", str(env_file),
                                    "--max-model-calls", "400", "--variants", "off,on", "--seeds", "17",
                                    "--limit-calls", "1", "--speed", "1", "--baseline-dir", str(base),
                                    "--setting", "PHONE_GATE_FLOW=conversational",
                                    "--max-calls-per-session", "60"])
                self.assertEqual(refused, 2)
                self.assertFalse((root / "out2").exists())

    def test_runbook_provider_command_fits_its_cap_and_reserves_evaluation(self):
        """Review finding: the documented command could never pass its own
        pre-check, and evaluation counted scenario units."""
        runbook = (ROOT / "docs/runbooks/phone-m036-s12.md").read_text(encoding="utf-8")
        line = next(l for l in runbook.splitlines() if "--mode provider" in l and "--evaluate" in l)
        args = line.split()
        flags = {}
        for flag in ("--max-model-calls", "--teacher-forced-turns", "--variants", "--seeds"):
            self.assertIn(flag, args, flag)
            flags[flag] = args[args.index(flag) + 1]
        code, projection = self._projection(["--max-model-calls", flags["--max-model-calls"], "--self-check",
                                             "--variants", flags["--variants"], "--seeds", flags["--seeds"],
                                             "--scenarios", "--evaluate",
                                             "--teacher-forced-turns", flags["--teacher-forced-turns"]])
        self.assertIsNotNone(projection, "the documented command must pass the projection pre-check")
        self.assertEqual(code, 2)  # stopped at the (patched) self-check, after the projection
        self.assertEqual(projection["evaluation_pairs"], 230)  # 115 calls x 2 seeds, never scenario units
        total = (projection["projected_model_requests"] + projection["evaluation_requests"]
                 + projection["self_check_requests"])
        self.assertLessEqual(total, int(flags["--max-model-calls"]))
        # The per-session cap is what is left AFTER the evaluation reservation.
        self.assertLessEqual(projection["per_session_cap"] * projection["units"] + projection["evaluation_requests"]
                             + projection["self_check_requests"], int(flags["--max-model-calls"]))
        self.assertGreaterEqual(projection["per_session_cap"], 50)


class TestScoringCaseExport(unittest.TestCase):
    """M036 lane E: the scoring hand-off must give the fresh scorer what
    production scores: the per-item ledger with its REAL gate marks (production
    reads ``is_gate = false`` only) and the boundary ledger (production's
    ``phone_session_progress`` question_key / question_index / disposition)."""

    @staticmethod
    def _result(variant):
        # Shape of the sim ON smoke (ebe5f4b9): the split half rides the next
        # question's boundary as a carried turn (no anchor) while its per-item
        # row sits in time order after an interrupted next-question line.
        items = [
            {"speaker": "bot", "text": "This call is recorded. Is it okay to continue?", "is_gate": True},
            {"speaker": "candidate", "text": "Yes, go ahead.", "is_gate": True},
            {"speaker": "bot", "text": "How many calls did you handle per day?", "is_gate": False},
            {"speaker": "candidate", "text": "Talk time is 3.5 hours.", "is_gate": False},
            {"speaker": "bot", "text": "[interrupted question] Have you worked day shifts be", "is_gate": False},
            {"speaker": "candidate", "text": "And almost 150 to 200 connected calls.", "is_gate": False},
            {"speaker": "bot", "text": "Have you worked day shifts before?", "is_gate": False},
            {"speaker": "candidate", "text": "Yes, day shifts.", "is_gate": False},
        ]
        boundaries = [
            {"question_key": "q3", "expected_index": 0, "disposition": "asked_answered",
             "turns": [{"speaker": "bot", "text": "How many calls?", "turn_started_at_ms": 1},
                       {"speaker": "candidate", "text": "Talk time is 3.5 hours.", "turn_started_at_ms": 2}]},
            {"question_key": "q4", "expected_index": 1, "disposition": None,
             "turns": [{"speaker": "bot", "text": "Have you worked day shifts before?", "turn_started_at_ms": 3},
                       {"speaker": "candidate", "text": "And almost 150 to 200 connected calls.",
                        "turn_started_at_ms": None},
                       {"speaker": "candidate", "text": "Yes, day shifts.", "turn_started_at_ms": 4}]},
        ]
        return {"source_id": "00000000-0000-4000-8000-000000000001", "seed": 17, "variant": variant,
                "scenario": None, "audit": {"ok": True}, "cap_exhausted": False,
                "api": {"items": items, "boundaries": boundaries}}

    def test_export_keeps_gate_marks_and_the_boundary_ledger(self):
        from tools import m036_simulator_eval as ev

        @dataclasses.dataclass
        class Q:
            key: str
            text: str
            mandatory: bool

        @dataclasses.dataclass
        class Call:
            source_id: str
            questions: list
            scoring_context: dict

        call = Call("00000000-0000-4000-8000-000000000001",
                    [Q("q3", "How many calls?", False), Q("q4", "Day shifts?", True)],
                    {"source_id": "00000000-0000-4000-8000-000000000001", "call_timestamp_ist": "2026-10-28 09:03",
                     "question_plan": [], "candidate_profile": {"skills": ["NEVER_EXPORTED"]}})
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / "evaluation" / "scoring-cases"
            count = ev.export_scoring_cases([self._result("off"), self._result("on")], {call.source_id: call},
                                            directory)
            on = json.loads((directory / f"{call.source_id}-on-17.json").read_text(encoding="utf-8"))
        self.assertEqual(count, 2)
        self.assertEqual([t["gate"] for t in on["turns"]], [True, True, False, False, False, False, False, False])
        self.assertEqual([t["text"] for t in on["turns"]][5], "And almost 150 to 200 connected calls.")
        # Production's phone_session_progress row: turn_count is len(p_turns)
        # (0086), so the carried continuation shows as q4's third turn.
        self.assertEqual(on["progress"], [
            {"question_key": "q3", "question_index": 0, "source_event_id": None, "turn_count": 2,
             "disposition": "asked_answered"},
            {"question_key": "q4", "question_index": 1, "source_event_id": None, "turn_count": 3,
             "disposition": None}])
        self.assertNotIn("candidate_profile", on["scoring_context"])
        self.assertNotIn("NEVER_EXPORTED", json.dumps(on))
        self.assertIsNone(on["role_title"], "no role line spoken: no title is invented")

    def test_boundary_ledger_adds_production_coverage_rows(self):
        # 0086 commit_phone_question_boundary_with_coverage: one extra
        # volunteered_with_evidence row per covered key at cursor + i, with the
        # source id suffixed ':coverage:' || md5(key) and the same turn count.
        import hashlib
        from tools import m036_simulator_eval as ev
        result = {"api": {"boundaries": [
            {"question_key": "q1", "expected_index": 0, "source_event_id": "q:q1", "disposition": "asked_answered",
             "covered_question_keys": ["q2", "q3"],
             "turns": [{"speaker": "bot", "text": "Q1?"}, {"speaker": "candidate", "text": "A."}]},
            {"question_key": "q4", "expected_index": 3, "source_event_id": "q:q4", "disposition": "asked_unanswered",
             "covered_question_keys": [],
             "turns": [{"speaker": "bot", "text": "Q4?"}, {"speaker": "candidate", "text": "Hmm."}]},
        ]}}
        md5 = lambda key: hashlib.md5(key.encode()).hexdigest()  # noqa: E731
        self.assertEqual(ev.boundary_ledger(result), [
            {"question_key": "q1", "question_index": 0, "source_event_id": "q:q1", "turn_count": 2,
             "disposition": "asked_answered"},
            {"question_key": "q2", "question_index": 1, "source_event_id": f"q:q1:coverage:{md5('q2')}",
             "turn_count": 2, "disposition": "volunteered_with_evidence"},
            {"question_key": "q3", "question_index": 2, "source_event_id": f"q:q1:coverage:{md5('q3')}",
             "turn_count": 2, "disposition": "volunteered_with_evidence"},
            {"question_key": "q4", "question_index": 3, "source_event_id": "q:q4", "turn_count": 2,
             "disposition": "asked_unanswered"}])

    def test_export_carries_the_spoken_role_title(self):
        from tools import m036_simulator_eval as ev

        @dataclasses.dataclass
        class Call:
            source_id: str
            questions: list
            scoring_context: dict
            role_title: str | None

        call = Call("00000000-0000-4000-8000-000000000001", [], {}, "Sales Program Advisor")
        with tempfile.TemporaryDirectory() as temp:
            directory = Path(temp) / "evaluation" / "scoring-cases"
            ev.export_scoring_cases([self._result("off"), self._result("on")], {call.source_id: call}, directory)
            on = json.loads((directory / f"{call.source_id}-on-17.json").read_text(encoding="utf-8"))
        self.assertEqual(on["role_title"], "Sales Program Advisor")


class TestScorerCommandStage(unittest.TestCase):
    """Review of lane E, finding 4: a slow or missing scorer must be reported
    FAILED with a fixed reason, never crash the evaluation (no report)."""

    def _evaluate(self, run_side_effect):
        from tools import m036_simulator_eval as ev
        with tempfile.TemporaryDirectory() as temp:
            out = Path(temp)
            (out / "evaluation").mkdir()
            with patch.object(ev.subprocess, "run", side_effect=run_side_effect) as runner:
                scoring = ev.run_scorer_command(["node", "score.ts"], out, cases=40)
            return {"scoring": scoring}, runner

    def test_timeout_is_failed_not_a_crash_and_scales_with_the_case_count(self):
        def boom(*args, **kwargs):
            raise subprocess.TimeoutExpired(cmd=args[0], timeout=kwargs.get("timeout"))
        report, runner = self._evaluate(boom)
        self.assertEqual(report["scoring"]["status"], "FAILED")
        self.assertEqual(report["scoring"]["reason"], "scorer_timeout")
        self.assertGreaterEqual(runner.call_args.kwargs["timeout"], 40 * 600)

    def test_missing_executable_is_failed(self):
        def missing(*args, **kwargs):
            raise FileNotFoundError("node")
        report, _ = self._evaluate(missing)
        self.assertEqual(report["scoring"]["status"], "FAILED")
        self.assertEqual(report["scoring"]["reason"], "scorer_not_started")

    def test_nonzero_exit_is_failed_and_zero_is_measured(self):
        done = subprocess.CompletedProcess(args=[], returncode=2, stdout="{}", stderr="")
        report, _ = self._evaluate(lambda *a, **k: done)
        self.assertEqual((report["scoring"]["status"], report["scoring"]["returncode"]), ("FAILED", 2))
        done = subprocess.CompletedProcess(args=[], returncode=0, stdout="{}", stderr="")
        report, _ = self._evaluate(lambda *a, **k: done)
        self.assertEqual(report["scoring"]["status"], "MEASURED")

    def test_the_scorer_gets_the_test_switch_the_isolated_evaluation_env_turns_off(self):
        # The evaluation child runs on profile_environment("off"), which pins
        # PHONE_M036_SIMULATION=off; the fresh scorer refuses to run without
        # it ON, so every --scorer-command run was FAILED (found end to end).
        # Only the switch is added; nothing else of the child env changes.
        done = subprocess.CompletedProcess(args=[], returncode=0, stdout="{}", stderr="")
        with patch.dict(os.environ, {"PHONE_M036_SIMULATION": "off", "PHONE_M036_BUNDLE": "off"}):
            _, runner = self._evaluate(lambda *a, **k: done)
            env = runner.call_args.kwargs["env"]
            self.assertEqual(env["PHONE_M036_SIMULATION"], "on")
            self.assertEqual(env["PHONE_M036_BUNDLE"], "off")
            self.assertEqual({k: v for k, v in env.items() if k != "PHONE_M036_SIMULATION"},
                             {k: v for k, v in os.environ.items() if k != "PHONE_M036_SIMULATION"})
            self.assertEqual(os.environ["PHONE_M036_SIMULATION"], "off", "the parent env is not mutated")


if __name__ == "__main__":
    unittest.main()
