"""M036 S11: the bundle master, its child table, dependency rules and start-up check.

Proves, without providers or network:

1. Contract: ``phone_m036_bundle.CHILDREN`` equals the committed
   ``config/m036-bundle-profile.json``; every child is declared, exampled
   ``off``, pinned ``"off"`` in fly.phone.toml, absent from the browser
   manifest and read literally somewhere in the runtime; the master has ONE
   runtime reader; the module is a stdlib leaf; the fingerprint matches the
   release tool's pinned values.
2. Master OFF overrides every child ON: every real reader (and the worker's
   effective map) is OFF under every non-``on`` master value, and every reader
   routes through the one master reader.
3. Dependency rules: the in-code prerequisites hold at the readers; every
   supported surgical-OFF state is a valid profile whose effective set is
   exactly "all minus the closure"; every broken rule is reported by id.
4. The start-up diagnostic: one content-free line with allowlisted fields that
   survive the real logger, wired into the phone worker's options.
5. Behaviour: on the real native coordinator (S12 virtual clock), master OFF
   with EVERY child ON equals all OFF, one child at a time and all at once;
   the whole bundle ON and every supported surgical-OFF state keep the
   turn-taking and clarification invariants, and the provider-only children
   (S03, S10, S08) never change a coordination decision.
"""
from __future__ import annotations

import ast
import json
import os
import re
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

# The suite modules install the SDK stubs before agent is imported.
from tests import test_m036_clarification_wording_matrix as cm
from tests import test_m036_general_followups as s13
from tests import test_m036_essential_repair as s07
from tests import test_m036_turn_taking_matrix as ttm
from tests.test_m036_preoutput_cancel import _Schedule

import agent as agent_mod
import closing
import observability
import phone
import phone_answer_assembly
import phone_early_answers
import phone_missed_answer
import phone_casual_acks
import phone_doubt_ask
import phone_auto_parts
import phone_candidate_qna_hold
import phone_m036_bundle as bundle
import phone_recovery
import phone_repair_ledger
import phone_speech_admission
import phone_speech_yield
import phone_stale_cancel
import phone_warm_facts

VOICE = Path(__file__).resolve().parents[1]
ROOT = VOICE.parents[1]
CONTRACT = json.loads((ROOT / "config" / "m036-bundle-profile.json").read_text(encoding="utf-8"))
MASTER = bundle.MASTER
CHILDREN = bundle.CHILD_NAMES

#: Pinned in scripts/m036-release-profile.test.mjs and the API bundle test too:
#: the three implementations must agree on the canonical text.
FINGERPRINT_ALL_ON = "971d-0356-87f5-bbb9"
FINGERPRINT_ALL_OFF = "ed94-6da6-497c-2e11"

#: Router settings the shipped fly.phone.toml pins (S04 needs the continuation router).
ROUTER = {"PHONE_TURN_MODE": "toolless", "PHONE_OBJECTIVE_PREEMPTIVE": "off"}

READERS = {
    "PHONE_SAARAS_V4": phone.phone_saaras_v4_enabled,
    "PHONE_STT_FINAL_METRICS": phone.phone_stt_final_metrics_enabled,
    "PHONE_BULBUL_V4": phone.phone_bulbul_v4_enabled,
    "PHONE_CARRIER_CALLBACK_GUARD": phone.phone_carrier_callback_guard_enabled,
    "PHONE_INTERRUPTED_CREDIT_GUARD": phone.phone_interrupted_credit_guard_enabled,
    "PHONE_WATCHDOG_SPEECH_PAUSE": phone_recovery.watchdog_speech_pause_enabled,
    "PHONE_STALE_REPLY_CANCEL": phone_stale_cancel.stale_reply_cancel_enabled,
    "PHONE_STREAMED_TAIL_RECOVERY": phone.phone_streamed_tail_recovery_enabled,
    "PHONE_REPEAT_PRESENCE_REPAIR": phone.phone_repeat_presence_repair_enabled,
    "PHONE_ESSENTIAL_ANSWER_REPAIR": phone.phone_essential_answer_repair_enabled,
    "PHONE_GENERAL_FOLLOWUPS": phone.phone_general_followups_enabled,
    "PHONE_WARM_FACTUAL_REPLIES": phone_warm_facts.phone_warm_factual_replies_enabled,
    "PHONE_DATED_ROLE_FACTS": phone_warm_facts.phone_dated_role_facts_enabled,
    "PHONE_NATURAL_RECONNECT": phone.phone_natural_reconnect_enabled,
    "PHONE_OPENING_SEAM": phone.phone_opening_seam_enabled,
    "PHONE_DELIVERED_QNA_CLOSE": closing.delivered_qna_close_enabled,
    "PHONE_TURN_INSTRUCTION_ORDER": phone.phone_turn_instruction_order_enabled,
    "PHONE_SUSTAINED_SPEECH_YIELD": phone_speech_yield.sustained_speech_yield_enabled,
    "PHONE_ANSWER_ASSEMBLY": phone_answer_assembly.answer_assembly_enabled,
    "PHONE_REPAIR_BUDGET": phone_repair_ledger.repair_budget_enabled,
    "PHONE_SPEECH_ADMISSION": phone_speech_admission.speech_admission_enabled,
    "PHONE_EARLY_ANSWER_MAPPING": phone_early_answers.early_answer_mapping_enabled,
    "PHONE_MISSED_ANSWER_REPAIR": phone_missed_answer.missed_answer_repair_enabled,
    "PHONE_CASUAL_ACKS": phone_casual_acks.phone_casual_acks_enabled,
    "PHONE_DOUBT_PART_ASK": phone_doubt_ask.doubt_part_ask_enabled,
    "PHONE_AUTO_QUESTION_PARTS": phone_auto_parts.auto_parts_enabled,
    "PHONE_CANDIDATE_QNA_HOLD": phone_candidate_qna_hold.enabled,
}


def full_env(master="on", *, off=(), extra=None):
    """Every M036 voice switch pinned (the ambient environment cannot leak)."""
    values = {MASTER: master, "PHONE_M036_SIMULATION": "off", **ROUTER}
    for name in CHILDREN:
        values[name] = "off" if name in off else "on"
    values.update(extra or {})
    return values


ALL_ON = full_env()
ALL_OFF = full_env("off", off=CHILDREN)
MASTER_OFF_ALL_ON = full_env("off")


def _runtime_sources():
    for path in sorted(VOICE.glob("*.py")):
        yield path, path.read_text(encoding="utf-8")


class TestContract(unittest.TestCase):
    def test_python_table_equals_the_committed_contract(self):
        voice = CONTRACT["apps"]["voice"]
        self.assertEqual(CONTRACT["master"], MASTER)
        self.assertEqual(
            [(c["name"], c["slice"], tuple(c["requires"]), tuple(c["profileRequires"]))
             for c in voice["children"]],
            [(c.name, c.slice_id, c.requires, c.profile_requires) for c in bundle.CHILDREN])
        self.assertEqual(voice["config"], dict(bundle.CONFIG_DEFAULTS))
        self.assertEqual(tuple(CONTRACT["crossApp"][0][k] for k in ("voice", "api")), bundle.CROSS_APP_PAIR)
        self.assertEqual(set(READERS), set(CHILDREN))

    def test_every_child_is_declared_exampled_pinned_and_read_literally(self):
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        declared = schema["components"]["voice-livekit"]["variables"]
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        manifest = (VOICE / "fly.phone.toml").read_text(encoding="utf-8")
        browser = (VOICE / "fly.toml").read_text(encoding="utf-8")
        runtime = "\n".join(text for _path, text in _runtime_sources())
        for name in (MASTER,) + CHILDREN:
            with self.subTest(name=name):
                self.assertEqual(declared[name], {"requiredInProduction": False, "secret": False})
                self.assertEqual(len(re.findall(rf"^{name}=off$", example, re.M)), 1)
                self.assertEqual(len(re.findall(rf'^  {name} = "off"$', manifest, re.M)), 1)
                self.assertNotIn(name, browser)
                self.assertIn(f'os.getenv("{name}")', runtime, "scanner-visible literal read")
        api = schema["components"]["api"]["variables"]
        self.assertEqual(sorted(n for n in CHILDREN if n in api), ["PHONE_DATED_ROLE_FACTS"],
                         "only the cross-app pair partner is declared in both apps")

    def test_the_master_has_exactly_one_runtime_reader(self):
        readers = []
        for path, text in _runtime_sources():
            for match in re.finditer(r'os\.(?:getenv|environ\.get)\(\s*"PHONE_M036_BUNDLE"|'
                                     r'os\.environ\[\s*"PHONE_M036_BUNDLE"', text):
                readers.append(path.name)
        self.assertEqual(readers, ["phone_m036_bundle.py"])
        for module in (phone, closing, phone_recovery, phone_stale_cancel, phone_warm_facts):
            self.assertIn("phone_m036_bundle.master_on()", Path(module.__file__).read_text(encoding="utf-8"))

    def test_the_bundle_module_is_a_stdlib_leaf_and_packaged(self):
        tree = ast.parse((VOICE / "phone_m036_bundle.py").read_text(encoding="utf-8"))
        imported = {alias.name.split(".")[0] for node in ast.walk(tree)
                    if isinstance(node, ast.Import) for alias in node.names}
        imported |= {node.module.split(".")[0] for node in ast.walk(tree)
                     if isinstance(node, ast.ImportFrom) and node.module}
        self.assertTrue(imported <= {"__future__", "hashlib", "os", "dataclasses", "typing"}, imported)
        copy = next(line for line in (VOICE / "Dockerfile").read_text(encoding="utf-8").splitlines()
                    if line.startswith("COPY agent.py"))
        self.assertIn(" phone_m036_bundle.py ", copy)
        quality = (ROOT / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        self.assertIn("app/voice-livekit/phone_m036_bundle.py", quality)
        self.assertIn("node scripts/m036-release-profile.test.mjs", quality)

    def test_fingerprint_matches_the_release_tool(self):
        self.assertEqual(bundle.fingerprint(ALL_ON), FINGERPRINT_ALL_ON)
        self.assertEqual(bundle.fingerprint(ALL_OFF), FINGERPRINT_ALL_OFF)
        self.assertEqual(bundle.fingerprint({}), FINGERPRINT_ALL_OFF, "unset = off, defaults pinned")
        self.assertEqual(bundle.fingerprint({**ALL_ON, MASTER: " ON "}), FINGERPRINT_ALL_ON)
        self.assertNotEqual(bundle.fingerprint({**ALL_ON, "PHONE_BULBUL_V4_VOICE": "roopa"}),
                            FINGERPRINT_ALL_ON, "configuration values are part of it")
        # Bundle review S11 (nit): a set-but-EMPTY voice makes phone_tts fall
        # back to v3 (release_blocked_invalid_profile), so it must never print
        # the expected all-on fingerprint; unset still means the default.
        self.assertNotEqual(bundle.fingerprint({**ALL_ON, "PHONE_BULBUL_V4_VOICE": ""}),
                            FINGERPRINT_ALL_ON)
        self.assertNotEqual(bundle.fingerprint({**ALL_ON, "PHONE_BULBUL_V4_VOICE": "  "}),
                            FINGERPRINT_ALL_ON)
        self.assertRegex(FINGERPRINT_ALL_ON, r"^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$")

    def test_the_go_live_runbook_names_what_a_healthy_worker_prints(self):
        """Review (lane A): the go-live check said `option_count=16` after a
        17th child was added; a healthy machine would then read as a partial
        failure (halt/rollback). Pin its count and fingerprints to the code."""
        runbook = (ROOT / "docs/runbooks/phone-m036-bundle.md").read_text(encoding="utf-8")
        counts = re.findall(r"`option_count=(\d+)`", runbook)
        self.assertTrue(counts)
        self.assertEqual({int(c) for c in counts}, {len(CHILDREN)})
        self.assertIn(f"`schema={FINGERPRINT_ALL_ON}`", runbook)
        self.assertIn(f"`schema={FINGERPRINT_ALL_OFF}`", runbook)
        rows = re.findall(r"^\| voice \| `(PHONE_[A-Z0-9_]+)` \|", runbook, re.M)
        self.assertEqual([r for r in rows if r in CHILDREN], list(CHILDREN))


class TestMasterOverridesEveryChild(unittest.TestCase):
    def effective(self, env):
        with patch.dict(os.environ, env, clear=False):
            return {name: bool(reader()) for name, reader in READERS.items()}, \
                agent_mod._m036_effective_children()

    def test_every_non_on_master_value_turns_every_child_off(self):
        for value in ("off", "", "false", "true", "1", "invalid", "o n", "OFF"):
            with self.subTest(master=value):
                readers, worker = self.effective(full_env(value))
                self.assertFalse(any(readers.values()), readers)
                self.assertFalse(any(worker.values()), worker)
        with patch.dict(os.environ, {name: "on" for name in CHILDREN}, clear=False):
            os.environ.pop(MASTER, None)
            self.assertFalse(any(reader() for reader in READERS.values()), "unset master = OFF")
            self.assertFalse(bundle.master_on())

    def test_master_on_with_every_child_on_turns_every_child_on(self):
        readers, worker = self.effective(full_env(" On "))
        self.assertTrue(all(readers.values()), readers)
        self.assertTrue(all(worker.values()), worker)

    def test_every_reader_routes_through_the_one_master_reader(self):
        with patch.dict(os.environ, ALL_ON, clear=False), \
                patch.object(bundle, "master_on", return_value=False):
            self.assertEqual([n for n, r in READERS.items() if r()], [])
        with patch.dict(os.environ, MASTER_OFF_ALL_ON, clear=False), \
                patch.object(bundle, "master_on", return_value=True):
            self.assertEqual([n for n, r in READERS.items() if not r()], [],
                             "no reader consults the master itself")

    def test_master_off_startup_report_is_bundle_off(self):
        with patch.dict(os.environ, MASTER_OFF_ALL_ON, clear=False):
            report = bundle.startup_report(agent_mod._m036_effective_children())
        self.assertEqual((report.status, report.master, report.effective_count), ("bundle_off", False, 0))
        self.assertEqual(report.requested_count, len(CHILDREN))
        self.assertEqual(report.violations, ())
        leak = bundle.startup_report({name: True for name in CHILDREN}, MASTER_OFF_ALL_ON)
        self.assertEqual((leak.status, leak.violations), ("unsupported_profile", ("master_off_leak",)))


class TestDependencyRules(unittest.TestCase):
    def worker(self, env):
        with patch.dict(os.environ, env, clear=False):
            return agent_mod._m036_effective_children()

    def test_in_code_prerequisites_hold_at_the_readers(self):
        for child in bundle.CHILDREN:
            for prerequisite in child.requires:
                with self.subTest(child=child.name, prerequisite=prerequisite):
                    effective = self.worker(full_env(off=(prerequisite,)))
                    self.assertFalse(effective[child.name])
        # S04 also needs the continuation router (turn mode / preemptive).
        for router in ({"PHONE_TURN_MODE": "toolfirst"}, {"PHONE_OBJECTIVE_PREEMPTIVE": "on"}):
            with self.subTest(router=router):
                self.assertFalse(self.worker(full_env(extra=router))["PHONE_STALE_REPLY_CANCEL"])

    def test_all_on_is_a_supported_profile(self):
        report = bundle.startup_report(self.worker(ALL_ON), ALL_ON)
        self.assertEqual((report.status, report.violations, report.inert), ("bundle_on", (), ()))
        self.assertEqual(report.effective_count, len(CHILDREN))
        self.assertEqual(report.fingerprint, FINGERPRINT_ALL_ON)

    def test_every_supported_surgical_off_state(self):
        expected_closures = {
            "PHONE_INTERRUPTED_CREDIT_GUARD": {"PHONE_STALE_REPLY_CANCEL", "PHONE_SUSTAINED_SPEECH_YIELD",
                                               "PHONE_ANSWER_ASSEMBLY"},
            "PHONE_WATCHDOG_SPEECH_PAUSE": {"PHONE_STALE_REPLY_CANCEL", "PHONE_STREAMED_TAIL_RECOVERY",
                                            "PHONE_DELIVERED_QNA_CLOSE", "PHONE_SUSTAINED_SPEECH_YIELD",
                                            "PHONE_SPEECH_ADMISSION"},
            "PHONE_REPEAT_PRESENCE_REPAIR": {"PHONE_ESSENTIAL_ANSWER_REPAIR", "PHONE_GENERAL_FOLLOWUPS",
                                             "PHONE_MISSED_ANSWER_REPAIR", "PHONE_DOUBT_PART_ASK",
                                             "PHONE_AUTO_QUESTION_PARTS"},
            # M036 S21 needs S20's ledger; S24 needs S06, S20 and S13.
            "PHONE_REPAIR_BUDGET": {"PHONE_SPEECH_ADMISSION", "PHONE_MISSED_ANSWER_REPAIR", "PHONE_DOUBT_PART_ASK",
                                    "PHONE_AUTO_QUESTION_PARTS"},
            "PHONE_GENERAL_FOLLOWUPS": {"PHONE_MISSED_ANSWER_REPAIR", "PHONE_DOUBT_PART_ASK",
                                        "PHONE_AUTO_QUESTION_PARTS"},
            # M036 S26 needs S24 (and S06, S20, S13); S27 needs S26. S28 needs none.
            "PHONE_MISSED_ANSWER_REPAIR": {"PHONE_DOUBT_PART_ASK", "PHONE_AUTO_QUESTION_PARTS"},
            "PHONE_DOUBT_PART_ASK": {"PHONE_AUTO_QUESTION_PARTS"},
            "PHONE_WARM_FACTUAL_REPLIES": {"PHONE_EARLY_ANSWER_MAPPING", "PHONE_CASUAL_ACKS"},
        }
        for name in CHILDREN:
            closure = bundle.supported_surgical_off(name)
            with self.subTest(surgical_off=name):
                self.assertEqual(closure[0], name)
                self.assertEqual(set(closure[1:]), expected_closures.get(name, set()))
                env = full_env(off=closure)
                effective = self.worker(env)
                report = bundle.startup_report(effective, env)
                self.assertEqual((report.status, report.violations, report.inert), ("bundle_on", (), ()))
                self.assertEqual({n for n, on in effective.items() if not on}, set(closure))

    def test_every_broken_rule_is_reported_by_id(self):
        broken = {
            "PHONE_INTERRUPTED_CREDIT_GUARD": ("s04_requires_s01", "s18_requires_s01", "s22_requires_s01"),
            "PHONE_WATCHDOG_SPEECH_PAUSE": ("s04_requires_s02", "s14_requires_s02", "s15_requires_s02",
                                            "s18_requires_s02", "s21_requires_s02"),
            "PHONE_REPEAT_PRESENCE_REPAIR": ("s07_requires_s06", "s13_requires_s06", "s24_requires_s06",
                                             "s26_requires_s06", "s27_requires_s06"),
            "PHONE_REPAIR_BUDGET": ("s21_requires_s20", "s24_requires_s20", "s26_requires_s20",
                                    "s27_requires_s20"),
            "PHONE_GENERAL_FOLLOWUPS": ("s24_requires_s13", "s26_requires_s13", "s27_requires_s13"),
            "PHONE_MISSED_ANSWER_REPAIR": ("s26_requires_s24", "s27_requires_s24"),
            "PHONE_DOUBT_PART_ASK": ("s27_requires_s26",),
            "PHONE_WARM_FACTUAL_REPLIES": ("s23_requires_s09", "s25_requires_s09"),
        }
        for prerequisite, rules in broken.items():
            with self.subTest(prerequisite_off=prerequisite):
                env = full_env(off=(prerequisite,))   # dependents left ON
                report = bundle.startup_report(self.worker(env), env)
                self.assertEqual(report.status, "unsupported_profile")
                self.assertEqual(report.violations, rules)

    def test_an_inert_child_without_a_named_rule_is_unsupported(self):
        env = full_env(extra={"PHONE_TURN_MODE": "toolfirst"})
        report = bundle.startup_report(self.worker(env), env)
        self.assertEqual(report.status, "unsupported_profile")
        self.assertEqual(report.violations, ("s04_inert",))
        self.assertEqual(report.inert, ("PHONE_STALE_REPLY_CANCEL",))


class TestStartupDiagnostic(unittest.TestCase):
    def emit(self, env):
        lines = []
        logger = observability.StructuredLogger("agent", writer=lines.append)
        with patch.dict(os.environ, env, clear=False), patch.object(agent_mod, "_log", logger):
            report = agent_mod._log_m036_bundle_profile()
        return report, [json.loads(line) for line in lines]

    def test_one_content_free_line_survives_the_real_logger(self):
        for env, status, phase, count, fp in (
                (ALL_ON, "bundle_on", "master_on", len(CHILDREN), FINGERPRINT_ALL_ON),
                (ALL_OFF, "bundle_off", "master_off", 0, FINGERPRINT_ALL_OFF)):
            with self.subTest(status=status):
                report, lines = self.emit(env)
                self.assertEqual(report.status, status)
                self.assertEqual(len(lines), 1, lines)
                line = lines[0]
                self.assertEqual(line["level"], "info")
                meta = {k: v for k, v in line.items()
                        if k not in {"timestamp", "level", "event", "component", "correlationId"}}
                self.assertEqual(meta, {"error_type": "phone_m036_bundle_profile", "error_category": status,
                                        "phase": phase, "schema": fp, "option_count": count})
                self.assertNotIn("PHONE_", json.dumps(line), "no flag names or values")

    def test_master_off_children_on_and_broken_rules_add_counted_lines(self):
        _report, lines = self.emit(MASTER_OFF_ALL_ON)
        self.assertEqual([l["error_category"] for l in lines], ["bundle_off", "children_requested_master_off"])
        self.assertEqual(lines[1]["option_count"], len(CHILDREN))
        _report, lines = self.emit(full_env(off=("PHONE_WATCHDOG_SPEECH_PAUSE",)))
        self.assertEqual(lines[0]["level"], "error")
        self.assertEqual(lines[0]["error_category"], "unsupported_profile")
        self.assertEqual([l.get("rejection_reason") for l in lines[1:]],
                         ["s04_requires_s02", "s14_requires_s02", "s15_requires_s02", "s18_requires_s02",
                          "s21_requires_s02"])
        self.assertNotIn("PHONE_", json.dumps(lines))

    def test_the_runbook_go_live_check_names_the_real_counts(self):
        # Finalize review B3: the runbook's step-5 numbers are what an
        # operator compares the start-up line with; a stale count reads a
        # correct deploy as a partial failure. They come from the real line.
        report, lines = self.emit(ALL_ON)
        runbook = (ROOT / "docs" / "runbooks" / "phone-m036-bundle.md").read_text(encoding="utf-8")
        self.assertEqual(report.effective_count, len(CHILDREN))
        self.assertIn(f"`option_count={lines[0]['option_count']}`", runbook)
        self.assertIn(f"`schema={lines[0]['schema']}`", runbook)
        self.assertEqual(re.findall(r"`option_count=(\d+)`", runbook),
                         [str(lines[0]["option_count"])])

    def test_a_failing_check_is_logged_and_never_stops_the_worker(self):
        log = MagicMock()
        with patch.object(agent_mod, "_log", log), patch.object(
            agent_mod.phone_m036_bundle, "startup_report", side_effect=KeyError("x"),
        ):
            self.assertIsNone(agent_mod._log_m036_bundle_profile())
        self.assertEqual(
            [c.kwargs.get("error_category") for c in log.error.call_args_list],
            ["profile_check_failed"],
        )
        log.info.assert_not_called()

    def test_the_phone_worker_options_run_the_check_once(self):
        tree = ast.parse((VOICE / "agent.py").read_text(encoding="utf-8"))
        build = next(node for node in tree.body
                     if isinstance(node, ast.FunctionDef) and node.name == "build_worker_options")
        calls = [node for node in ast.walk(build) if isinstance(node, ast.Call)
                 and isinstance(node.func, ast.Name) and node.func.id == "_log_m036_bundle_profile"]
        self.assertEqual(len(calls), 1)
        phone_branch = next(node for node in ast.walk(build) if isinstance(node, ast.If)
                            and isinstance(node.test, ast.Name) and node.test.id == "agent_name")
        self.assertIn(calls[0], list(ast.walk(phone_branch)), "phone worker only")


# -- behaviour on the real coordinator ----------------------------------------

#: The provider-only children: they change STT / TTS / gate construction, never
#: a coordination decision in the scripted harness.
PROVIDER_ONLY = ("PHONE_SAARAS_V4", "PHONE_STT_FINAL_METRICS", "PHONE_BULBUL_V4",
                 "PHONE_CARRIER_CALLBACK_GUARD")


class TestClarificationPathWholeBundle(cm._Matrix):
    """The S06/S07/S13 driver on whole-bundle profiles (every switch pinned)."""

    TURNS = [s07.UNRELATED, "Thirty days.", "Could you repeat that?",
             "Around 120 calls daily.", "Three hours."]

    def setUp(self):
        super().setUp()
        self.QUESTIONS = (("k1", s13.Q["q8"]), ("k2", s13.Q["q3"]), ("k3", s13.NEXT_Q))

    def comparable(self, env):
        return s13._S13Coordinator._comparable(self.run_profile(self.TURNS, env))

    def test_master_off_with_every_child_on_equals_all_off(self):
        off = self.comparable(ALL_OFF)
        self.assertEqual(self.comparable(MASTER_OFF_ALL_ON), off)
        for name in CHILDREN:
            with self.subTest(only_child_on=name):
                self.assertEqual(self.comparable(full_env("off", off=tuple(n for n in CHILDREN if n != name))), off)

    def test_provider_only_children_never_change_a_decision(self):
        self.assertEqual(self.comparable(ALL_ON), self.comparable(full_env(off=PROVIDER_ONLY)))

    def test_all_on_and_every_surgical_state_keep_the_clarification_bounds(self):
        states = {"all_on": ()}
        states.update({f"off:{n}": bundle.supported_surgical_off(n) for n in CHILDREN})
        for label, closure in states.items():
            with self.subTest(state=label):
                out = self.run_profile(self.TURNS, full_env(off=closure))
                spontaneous, essential = out["ledger"]
                self.assertLessEqual(spontaneous, 3)
                self.assertLessEqual(essential, 2)
                self.assertLessEqual(max(out["answer_reasks"].values(), default=0), 2)
                self.assertEqual(out["keys"], sorted(set(out["keys"]), key=out["keys"].index),
                                 "no key committed twice")
                self.assertTrue(set(out["keys"]) <= {"k1", "k2", "k3"})
                repair_on = {"PHONE_ESSENTIAL_ANSWER_REPAIR", "PHONE_GENERAL_FOLLOWUPS"} - set(closure)
                if not repair_on:
                    self.assertEqual(out["ledger"], (0, 0), "no probe once both repair children are off")


class TestTurnTakingWholeBundle(ttm._MatrixCoordinator):
    """S04's failure schedules (S01 + S02 + S04 + S14 owners) with the WHOLE
    bundle ON, in every supported surgical state, and master OFF."""

    SCHEDULES = ttm.TestS04ScenariosWithS14On.SCHEDULES

    def run_case(self, env, name):
        case = dict(self.SCHEDULES[name])
        schedule = case.pop("schedule")
        return self.go(env, schedule, **case)

    def test_whole_bundle_on_equals_the_turn_taking_owners_alone(self):
        owners_only = full_env(off=tuple(n for n in CHILDREN if n not in ttm._NAMES))
        # M036 S20: the shared repair ledger owns the re-ask counters. With it
        # OFF the whole bundle equals the owners alone exactly, as before S20.
        # With it ON it equals the owners plus S20 exactly, and differs from
        # the owners alone only in its own counter coalescing (a re-ask S04
        # cancelled before output is re-authored, not charged again).
        s20 = "PHONE_REPAIR_BUDGET"
        owners_and_s20 = full_env(off=tuple(
            n for n in CHILDREN if n not in ttm._NAMES and n != s20))
        for name in self.SCHEDULES:
            with self.subTest(case=name):
                owners = self.run_case(owners_only, name)
                self.assertEqual(self.run_case(full_env(off=(s20,)), name), owners)
                whole = self.run_case(ALL_ON, name)
                self.assertEqual(whole, self.run_case(owners_and_s20, name))
                self.assertEqual(
                    {k: v for k, v in whole.items() if k != "interrupt_reasks"},
                    {k: v for k, v in owners.items() if k != "interrupt_reasks"},
                )
                self.assertLessEqual(len(whole["says"]), 1, whole["says"])
                self.assertFalse(whole["owner"]["active_after_teardown"])
                self.assertGreaterEqual(whole["counters"].get("cancelled", 0), 1, "S04 really acted")

    def test_master_off_with_every_child_on_equals_all_off(self):
        schedule = _Schedule(resume=0.3, frame=None, eou_lag=9.0)
        self.tail_at = 2.5
        self.assertEqual(self.go(MASTER_OFF_ALL_ON, schedule), self.go(ALL_OFF, schedule))

    def test_every_surgical_state_keeps_one_owner_and_at_most_one_fallback(self):
        for name in CHILDREN:
            closure = bundle.supported_surgical_off(name)
            with self.subTest(surgical_off=name):
                out = self.run_case(full_env(off=closure), "cancel_then_one_s02_fallback")
                self.assertLessEqual(len(out["says"]), 1, out["says"])
                if out["owner"]["active_after_teardown"] is not None:
                    self.assertFalse(out["owner"]["active_after_teardown"])
                cancelled = (out["counters"] or {}).get("cancelled", 0)
                if "PHONE_STALE_REPLY_CANCEL" in closure:
                    self.assertEqual(cancelled, 0, "S04 is off in this state")
                else:
                    self.assertGreaterEqual(cancelled, 1)

    def test_provider_only_children_never_change_a_turn_taking_decision(self):
        for name in self.SCHEDULES:
            with self.subTest(case=name):
                self.assertEqual(self.run_case(ALL_ON, name),
                                 self.run_case(full_env(off=PROVIDER_ONLY), name))


if __name__ == "__main__":
    unittest.main()
