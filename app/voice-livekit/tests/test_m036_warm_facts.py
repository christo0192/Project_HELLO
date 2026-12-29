"""M036 S09: warm factual replies and dated role facts. No providers or DB.

Synthetic fixtures only. OFF is pinned to the parent commit's exact prompt
bytes (sha256 of fixed fixtures computed on 6bf42906); ON assertions are
separate and each one fails without the feature.
"""
from __future__ import annotations

import ast
import asyncio
from datetime import datetime, timedelta, timezone
import functools
import hashlib
import json
import os
from pathlib import Path
import re
import types
import unittest
from unittest.mock import MagicMock, patch

from tests.test_m036_timing_bank import _VirtualCoordinatorTest
from tests.test_phone_gate import _default_state, _make_native_coordinator
from tests import test_phone_overlap_merge as overlap_tests
import agent as agent_mod
import phone
import phone_warm_facts as wf
import prompting

_WORKER = Path(__file__).resolve().parents[1]
_ROOT = _WORKER.parents[1]

CHILDREN = ("PHONE_WARM_FACTUAL_REPLIES", "PHONE_DATED_ROLE_FACTS")
OFF = {"PHONE_M036_BUNDLE": "off", **{c: "off" for c in CHILDREN}}
ON = {"PHONE_M036_BUNDLE": "on", **{c: "on" for c in CHILDREN}}
MASTER_OFF = {"PHONE_M036_BUNDLE": "off", **{c: "on" for c in CHILDREN}}
WARM_ONLY = {"PHONE_M036_BUNDLE": "on", "PHONE_WARM_FACTUAL_REPLIES": "on",
             "PHONE_DATED_ROLE_FACTS": "off"}
DATED_ONLY = {"PHONE_M036_BUNDLE": "on", "PHONE_WARM_FACTUAL_REPLIES": "off",
              "PHONE_DATED_ROLE_FACTS": "on"}
VALUE_VARS = ("PHONE_ROLE_FACTS_PROFILE", "PHONE_ROLE_JOINING_DATE", "PHONE_ROLE_PAY_CEILING")

DATED_Q = ("What is your notice period, and if things move ahead, would you be "
           "able to start by November 10th?")
OPEN_Q = wf.PHONE_OPEN_AVAILABILITY_OBJECTIVE

#: sha256 of the fixtures below, computed on the PARENT commit 6bf42906
#: (before S09). OFF, and master OFF with every child ON, must reproduce them.
PARENT_HASHES = {
    "instr_resume": "7bb7dccb652efe657e82aff7f5c1605d4f03663fbdc9b1cb2d6df59b4bf120fb",
    "instr_no_resume": "f020e11b302b9419aba1480f25d73857446797c07eb5c26d6bde510765194717",
    "question_resume": "4dfe1883af31ff6101923039cdb83b74b5d96c478883c379021b8c3563f0018c",
    "question_no_resume": "f0b33ab148d43888990bf2bf42e91f50e351f376d8764e5a8f0ab860eee87bf0",
    "browser_prompt": "efdffb1c633a87269e114636bb5e8b82ca3b26a4505ba92892c6d48ba1f66b89",
    "fallback": "ed1b853e7ca880f826151bf9b5c835e37d61d7c60017dec7c95b8fc85a1a3eee",
    "rider": "a06770800183b9e2c1696e7132624378ef0cbad6cf672bd0d976db120c1e8f37",
}


def _h(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _state(resume: bool) -> "phone.PhoneAssessmentState":
    state = phone.PhoneAssessmentState(ok=True)
    state.candidate_name = "Asha"
    state.role_title = "Inside Sales Executive"
    state.role_focus = "Consultative selling"
    state.role_required_skills = ["CRM", "Cold calling"]
    # Historic recruiter text: the stale 10 LPA / November 10th config.
    state.interviewer_instructions = "Budget is 10 LPA. Joining by November 10th."
    state.resume_facts = ({"name": "Asha", "current_role": "Sales Associate",
                           "experience_years": 4} if resume else {})
    return state


def _question():
    return phone.PhonePlanQuestion("k_notice", DATED_Q, True, "Probe the earliest realistic start.")


def _fixture_hashes() -> dict[str, str]:
    q = _question()
    return {
        "instr_resume": _h(agent_mod._phone_instructions_text(_state(True))),
        "instr_no_resume": _h(agent_mod._phone_instructions_text(_state(False))),
        "question_resume": _h(agent_mod.phone_question_instructions(q, "Inside Sales Executive", True)),
        "question_no_resume": _h(agent_mod.phone_question_instructions(q, "Inside Sales Executive", False)),
        "browser_prompt": _h(prompting.system_prompt("Asha", "Inside Sales Executive", "f", "r", "q", "g")),
        "fallback": _h("|".join(
            phone.phone_fallback_reply(q, "One month.", cursor_index=i) for i in range(5))),
        "rider": _h(wf.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER)),
    }


def _env(profile: dict[str, str], **values: str):
    env = {k: v for k, v in os.environ.items() if not k.startswith("PHONE_")}
    env.update(profile)
    env.update(values)
    return patch.dict(os.environ, env, clear=True)


def _profile_json(**overrides) -> str:
    meta = {"roleId": "role-1", "version": "v1", "ownerVerified": True,
            "effectiveDateIst": "2026-11-01", "expiresDateIst": "2026-12-31"}
    meta.update(overrides)
    return json.dumps(meta)


AT = datetime(2026, 11, 28, 6, 0, tzinfo=timezone.utc)  # 11:30 IST


def _paired():
    """Contract tests of the KNOWN path: pretend the API scorer is paired."""
    return patch.object(wf, "PHONE_ROLE_FACTS_SCORER_PAIRED", True)


class TestFlagsAndWiring(unittest.TestCase):
    def test_literal_flags_require_master_and_child_trimmed_on(self):
        readers = {"PHONE_WARM_FACTUAL_REPLIES": wf.phone_warm_factual_replies_enabled,
                   "PHONE_DATED_ROLE_FACTS": wf.phone_dated_role_facts_enabled}
        for flag, reader in readers.items():
            for master in (None, "", "off", "false", "1", "ON", " on "):
                for child in (None, "", "off", "true", "yes", "On", " on\t"):
                    with self.subTest(flag=flag, master=master, child=child), \
                            patch.dict(os.environ, {}, clear=True):
                        if master is not None:
                            os.environ["PHONE_M036_BUNDLE"] = master
                        if child is not None:
                            os.environ[flag] = child
                        self.assertEqual(
                            reader(),
                            master in ("ON", " on ") and child in ("On", " on\t"),
                        )

    def test_voice_manifest_placement(self):
        schema = json.loads((_ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        voice = schema["components"]["voice-livekit"]["variables"]
        api = schema["components"]["api"]["variables"]
        example = (_WORKER / ".env.example").read_text(encoding="utf-8")
        phone_toml = (_WORKER / "fly.phone.toml").read_text(encoding="utf-8")
        browser_toml = (_WORKER / "fly.toml").read_text(encoding="utf-8")
        pins = {"PHONE_WARM_FACTUAL_REPLIES": "off", "PHONE_DATED_ROLE_FACTS": "off",
                "PHONE_ROLE_FACTS_PROFILE": "UNKNOWN", "PHONE_ROLE_JOINING_DATE": "UNKNOWN",
                "PHONE_ROLE_PAY_CEILING": "UNKNOWN"}
        for name, value in pins.items():
            with self.subTest(name=name):
                self.assertEqual(voice[name], {"requiredInProduction": False, "secret": False})
                if name == "PHONE_DATED_ROLE_FACTS":
                    # M036 S11: the API mirrors the date policy it pairs with the scorer.
                    self.assertEqual(api[name], {"requiredInProduction": False, "secret": False})
                else:
                    # This slice adds no API reader, so no API declaration.
                    self.assertNotIn(name, api)
                self.assertIn(f"\n{name}={value}\n", example)
                self.assertEqual(phone_toml.count(f'  {name} = "{value}"\n'), 1)
                self.assertNotIn(name, browser_toml)

    def test_module_packaging_and_exact_reads(self):
        dockerfile = (_WORKER / "Dockerfile").read_text(encoding="utf-8")
        quality = (_ROOT / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        copy = next(line for line in dockerfile.splitlines()
                    if line.startswith("COPY agent.py"))
        self.assertIn(" phone_warm_facts.py ", copy)
        self.assertIn("app/voice-livekit/phone_warm_facts.py", quality)
        source = (_WORKER / "phone_warm_facts.py").read_text(encoding="utf-8")
        self.assertEqual(
            set(re.findall(r'os\.getenv\("([A-Z0-9_]+)"\)', source)),
            {*CHILDREN, *VALUE_VARS},
        )
        self.assertEqual(source.count("master_on = phone_m036_bundle.master_on()"), 2)  # M036 S11: the one master reader
        tree = ast.parse(source)
        imported = {alias.name.split(".")[0] for node in ast.walk(tree)
                    if isinstance(node, ast.Import) for alias in node.names}
        imported |= {node.module.split(".")[0] for node in ast.walk(tree)
                     if isinstance(node, ast.ImportFrom) and node.module}
        # Pure stdlib plus the stdlib-only master leaf (M036 S11): no worker
        # module, so no import cycle with phone.py.
        self.assertTrue(imported <= {"__future__", "json", "os", "re", "dataclasses",
                                     "datetime", "typing", "phone_m036_bundle"}, imported)


class TestRoleLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_role_facts"}


class TestPhoneLogAllowlist(unittest.TestCase):
    def test_claim_audit_log_uses_allowlisted_keys_only(self):
        import observability  # noqa: PLC0415
        allowed = set(observability._ALLOWED_META_KEYS) | {"error_type"}
        tree = ast.parse((_WORKER / "phone.py").read_text(encoding="utf-8"))
        found = []
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) \
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == "_log":
                kinds = {k.arg: k.value for k in node.keywords if k.arg}
                et = kinds.get("error_type")
                if isinstance(et, ast.Constant) and et.value == "phone_warm_claim_audit":
                    found.append(sorted(set(kinds) - allowed))
        self.assertEqual(found, [[]])


class TestRoleFactsResolution(unittest.TestCase):
    """The S05 version-1 contract (phone-policy.ts), mirrored exactly."""

    def resolve(self, at=AT, role="role-1", **values):
        env = {"PHONE_ROLE_FACTS_PROFILE": _profile_json(), **values}
        with _env(ON, **env), _paired():
            return wf.phone_resolve_role_facts_at_read_time(role, at)

    def test_known_values_stay_unknown_until_the_scorer_is_paired(self):
        # Default build: the API scorer reads no PHONE_ROLE_* value yet, so a
        # KNOWN voice value must not be spoken (voice and scorer would diverge).
        with _env(ON, PHONE_ROLE_FACTS_PROFILE=_profile_json(),
                  PHONE_ROLE_JOINING_DATE="2026-12-15", PHONE_ROLE_PAY_CEILING="1200000"):
            facts = wf.phone_resolve_role_facts_at_read_time("role-1", AT)
        self.assertFalse(wf.PHONE_ROLE_FACTS_SCORER_PAIRED)
        self.assertEqual((facts.joining_date.status, facts.joining_date.reason, facts.joining_date.value),
                         ("unknown", "scorer_unpaired", None))
        self.assertEqual((facts.pay_ceiling.status, facts.pay_ceiling.reason, facts.pay_ceiling.value),
                         ("unknown", "scorer_unpaired", None))
        self.assertEqual(wf.phone_role_facts_log_category(facts),
                         "joining_scorer_unpaired__pay_scorer_unpaired")
        block = wf.phone_role_facts_prompt_text(facts)
        self.assertIn("Joining date: not confirmed", block)
        self.assertNotRegex(block, r"\d")
        # UNKNOWN reasons pass through untouched.
        unknown = self.resolve(PHONE_ROLE_JOINING_DATE="UNKNOWN")
        self.assertIs(wf.phone_role_facts_paired_with_scorer(unknown, paired=False).joining_date,
                      unknown.joining_date)

    def test_owner_unknown_values_resolve_unknown(self):
        facts = self.resolve(PHONE_ROLE_JOINING_DATE="UNKNOWN", PHONE_ROLE_PAY_CEILING="UNKNOWN")
        self.assertEqual((facts.joining_date.status, facts.joining_date.reason),
                         ("unknown", "not_configured"))
        self.assertEqual((facts.pay_ceiling.status, facts.pay_ceiling.reason),
                         ("unknown", "not_configured"))
        self.assertEqual((facts.role_id, facts.profile_version, facts.call_date_ist,
                          facts.effective_date_ist, facts.expires_date_ist),
                         ("role-1", "v1", "2026-11-28", "2026-11-01", "2026-12-31"))

    def test_joining_date_today_future_past_missing_year_and_invalid(self):
        for value, expected in (
            ("2026-11-28", ("known", "2026-11-28", None)),   # today (IST)
            ("2026-12-15", ("known", "2026-12-15", None)),   # future
            ("2026-11-10", ("unknown", None, "expired")),    # past date
            ("11-10", ("unknown", None, "invalid_value")),   # missing year
            ("November 10", ("unknown", None, "invalid_value")),
            ("2026-02-30", ("unknown", None, "invalid_value")),
        ):
            with self.subTest(value=value):
                fact = self.resolve(PHONE_ROLE_JOINING_DATE=value).joining_date
                self.assertEqual((fact.status, fact.value, fact.reason), expected)

    def test_ist_midnight_uses_the_ist_calendar_date(self):
        before = datetime(2026, 11, 28, 18, 29, 59, tzinfo=timezone.utc)  # 23:59:59 IST
        after = datetime(2026, 11, 28, 18, 30, 0, tzinfo=timezone.utc)    # 00:00 IST 29th
        self.assertEqual(self.resolve(at=before, PHONE_ROLE_JOINING_DATE="2026-11-28")
                         .joining_date.status, "known")
        late = self.resolve(at=after, PHONE_ROLE_JOINING_DATE="2026-11-28")
        self.assertEqual((late.call_date_ist, late.joining_date.reason), ("2026-11-29", "expired"))
        naive = self.resolve(at=datetime(2026, 11, 28, 12, 0), PHONE_ROLE_JOINING_DATE="2026-12-01")
        self.assertEqual(naive.joining_date.reason, "call_date_unknown")

    def test_profile_window_role_and_verification(self):
        cases = (
            ({"PHONE_ROLE_FACTS_PROFILE": _profile_json(roleId="role-2")}, "role_mismatch"),
            ({"PHONE_ROLE_FACTS_PROFILE": _profile_json(ownerVerified="true")}, "unverified"),
            ({"PHONE_ROLE_FACTS_PROFILE": _profile_json(effectiveDateIst="2026-12-01")}, "not_effective"),
            ({"PHONE_ROLE_FACTS_PROFILE": _profile_json(expiresDateIst="2026-11-27",
                                                       effectiveDateIst="2026-11-01")}, "expired"),
            ({"PHONE_ROLE_FACTS_PROFILE": _profile_json(version="v 1")}, "invalid_profile"),
            ({"PHONE_ROLE_FACTS_PROFILE": _profile_json(schemaVersion=2)}, "invalid_profile"),
            ({"PHONE_ROLE_FACTS_PROFILE": "{not json"}, "not_configured"),
            ({"PHONE_ROLE_FACTS_PROFILE": "UNKNOWN"}, "not_configured"),
        )
        for env, reason in cases:
            with self.subTest(reason=reason, env=env):
                with _env(ON, PHONE_ROLE_JOINING_DATE="2026-12-15",
                          PHONE_ROLE_PAY_CEILING="1200000", **env):
                    facts = wf.phone_resolve_role_facts_at_read_time("role-1", AT)
                self.assertEqual(facts.joining_date.reason, reason)
                self.assertEqual(facts.pay_ceiling.reason, reason)
                self.assertIsNone(facts.joining_date.value)
        # An unsafe role id never matches.
        self.assertEqual(self.resolve(role="role 1", PHONE_ROLE_JOINING_DATE="2026-12-15")
                         .joining_date.reason, "role_mismatch")

    def test_pay_ceiling_values(self):
        for value, expected in (
            ("3000000", ("known", {"amount": 3000000, "currency": "INR", "period": "year"})),
            ("100000", ("known", {"amount": 100000, "currency": "INR", "period": "year"})),
            ("100000000", ("known", {"amount": 100000000, "currency": "INR", "period": "year"})),
            # Unit slips (12 meaning 12 LPA) and absurd figures are invalid.
            ("12", ("unknown", None)),
            ("99999", ("unknown", None)),
            ("100000001", ("unknown", None)),
            ("10 LPA", ("unknown", None)),
            ("0", ("unknown", None)),
            ("-5", ("unknown", None)),
            ("UNKNOWN", ("unknown", None)),
        ):
            with self.subTest(value=value):
                fact = self.resolve(PHONE_ROLE_PAY_CEILING=value).pay_ceiling
                self.assertEqual((fact.status, fact.value), expected)

    def test_off_profiles_resolve_nothing(self):
        for profile in (OFF, MASTER_OFF, WARM_ONLY):
            with self.subTest(profile=profile), _env(
                    profile, PHONE_ROLE_FACTS_PROFILE=_profile_json(),
                    PHONE_ROLE_JOINING_DATE="2026-12-15"):
                self.assertIsNone(wf.phone_resolve_role_facts_at_read_time("role-1", AT))

    def test_log_category_carries_reasons_never_values(self):
        facts = self.resolve(PHONE_ROLE_JOINING_DATE="2026-12-15", PHONE_ROLE_PAY_CEILING="1200000")
        category = wf.phone_role_facts_log_category(facts)
        self.assertEqual(category, "joining_known__pay_known")
        self.assertNotRegex(category, r"\d")


class TestRoleFactsPromptBlock(unittest.TestCase):
    def test_unknown_block_defers_warmly_and_states_no_figures(self):
        with _env(ON):
            facts = wf.phone_resolve_role_facts_at_read_time("role-1", AT)
        block = wf.phone_role_facts_prompt_text(facts)
        self.assertIn("Joining date: not confirmed", block)
        self.assertIn("notice period", block)
        self.assertIn("ONE warm, honest deferral", block)
        self.assertIn(wf.PHONE_PAY_DEFERRAL_EXAMPLE, block)
        # Never a date, amount or the historic 10 LPA config.
        self.assertNotRegex(block, r"\d")
        self.assertNotIn("LPA", block)

    def test_known_block_states_only_the_verified_values(self):
        with _env(ON, PHONE_ROLE_FACTS_PROFILE=_profile_json(),
                  PHONE_ROLE_JOINING_DATE="2026-12-15", PHONE_ROLE_PAY_CEILING="1250000"), _paired():
            facts = wf.phone_resolve_role_facts_at_read_time("role-1", AT)
        block = wf.phone_role_facts_prompt_text(facts)
        self.assertIn("15 December 2026", block)
        self.assertIn("12.5 lakh rupees a year", block)
        self.assertIn("never say their figure is acceptable", block)
        self.assertEqual(wf.phone_role_facts_prompt_text(None), "")


class TestDatedObjective(unittest.TestCase):
    def test_stored_dated_question_becomes_open_availability_on(self):
        with _env(ON):
            q = _question()
        self.assertEqual(q.spoken_text, OPEN_Q)
        # Stored raw text and key are preserved.
        self.assertEqual((q.key, q.text), ("k_notice", DATED_Q))
        self.assertNotRegex(q.spoken_text, r"\d")

    def test_off_and_master_off_keep_the_stored_wording(self):
        for profile in (OFF, MASTER_OFF, WARM_ONLY):
            with self.subTest(profile=profile), _env(profile):
                self.assertEqual(_question().spoken_text, DATED_Q)

    def test_only_dated_start_deadlines_are_rewritten(self):
        with _env(ON):
            for text, dated in (
                ("Can you join on 10 Nov?", True),
                ("Would you be able to start by the 1st of December 2026?", True),
                ("Could you start before 10/12/2026?", True),
                ("Could you join by 2026-11-10?", True),
                ("Could you start before 10/12?", False),  # no year: not a date
                ("What is your notice period?", False),
                ("Are you okay to start from 9-6 shifts?", False),
                ("Where did you work in November 2024?", False),
                ("What is your current CTC?", False),
            ):
                with self.subTest(text=text):
                    self.assertEqual(wf.phone_dated_objective(text) == OPEN_Q, dated)

    def test_only_a_notice_or_availability_objective_is_rewritten(self):
        with _env(ON):
            for text in (
                # A compound compensation + date question keeps the pay ask.
                "What is your current and expected CTC, and could you join by November 10th?",
                # A competency question that happens to hold a date.
                "How do you report on your weekly pipeline by the 5th of May deadline?",
                # "1/2 day shifts" is not a date.
                "If you join on 1/2 day shifts, are you fine?",
                # A second, unrelated ask beside the dated one.
                "Tell me about your last role. Could you start by Nov 10?",
                "What tools do you use, and could you start by November 10th?",
            ):
                with self.subTest(text=text):
                    q = phone.PhonePlanQuestion("k", text, True, "Ask by November 10th.")
                    self.assertEqual(q.spoken_text, text)
                    self.assertIs(q.objective_text, q.text)
                    self.assertEqual(q.hint, "Ask by November 10th.")
            # The compensation objective is still recognised on the spoken text.
            pay = phone.PhonePlanQuestion(
                "k", "What is your current and expected CTC, and could you join by November 10th?",
                True, None)
            self.assertTrue(phone.phone_is_compensation_objective(pay.spoken_text))

    def test_rewritten_objective_is_what_coverage_and_answers_are_judged_on(self):
        delivered = ("Thanks for that. What is your notice period, and when could you "
                     "realistically join?")
        with _env(ON):
            q = phone.PhonePlanQuestion("k_notice", DATED_Q, True, "Push for November 10th.")
        self.assertEqual(q.objective_text, OPEN_Q)
        self.assertEqual(q.text, DATED_Q)
        # A dated hint is dropped so the stale deadline cannot reach probing.
        self.assertIsNone(q.hint)
        with _env(ON):
            undated = phone.PhonePlanQuestion("k_notice", DATED_Q, True, "Probe the earliest start.")
        self.assertEqual(undated.hint, "Probe the earliest start.")
        # The deterministic precheck credits the delivered ask only against
        # the resolved objective (the raw text names a date it never asked).
        self.assertTrue(phone.phone_coverage_precheck(q.objective_text, delivered))
        self.assertIsNot(phone.phone_coverage_precheck(q.text, delivered), True)
        with _env(OFF):
            plain = phone.PhonePlanQuestion("k_notice", DATED_Q, True, "Push for November 10th.")
        self.assertIs(plain.objective_text, plain.text)
        self.assertEqual(plain.hint, "Push for November 10th.")
        # agent.py judges every answer/coverage site on the resolved objective.
        src = (_WORKER / "agent.py").read_text(encoding="utf-8")
        for stale in ("phone_coverage_precheck(question.text", "question_text=question.text,",
                      "phone_answer_covers_objective(question.text",
                      "phone_turn_dimensions(question.text",
                      "phone_answer_covers_objective(future.text"):
            self.assertNotIn(stale, src)

    def test_resolution_is_time_independent(self):
        # The objective never depends on the call date, so every leg's parse
        # (and an IST midnight crossing) yields the same objective.
        with _env(ON, PHONE_ROLE_FACTS_PROFILE=_profile_json(),
                  PHONE_ROLE_JOINING_DATE="2026-11-10"):
            first = _question().spoken_text
            with patch.object(wf, "datetime") as fake:
                fake.now.return_value = AT + timedelta(days=40)
                second = _question().spoken_text
        self.assertEqual(first, second)


class TestPromptSnapshots(unittest.TestCase):
    def setUp(self):
        # tests/test_agent.py reloads agent.py against a MOCK prompting module
        # (then restores sys.modules, not agent's bound names), so in a shared
        # run agent's prompting helpers can still be MagicMocks. These byte
        # snapshots are about the REAL prompt text: bind the real helpers.
        restore = patch.multiple(
            agent_mod,
            build_prompt_context=prompting.build_prompt_context,
            collect_prompt_metadata=prompting.collect_prompt_metadata,
            prompting_format_questions=prompting.format_questions,
            prompting_format_resume_facts=prompting.format_resume_facts,
            opening_line=prompting.opening_line,
            system_prompt=prompting.system_prompt,
        )
        restore.start()
        self.addCleanup(restore.stop)

    def test_off_and_master_off_equal_the_parent_commit_bytes(self):
        for profile in (OFF, MASTER_OFF, {}):
            with self.subTest(profile=profile), _env(
                    profile, PHONE_ROLE_FACTS_PROFILE=_profile_json(),
                    PHONE_ROLE_JOINING_DATE="2026-12-15"):
                self.assertEqual(_fixture_hashes(), PARENT_HASHES)

    def test_surgical_child_off_keeps_its_surfaces(self):
        with _env(DATED_ONLY):
            hashes = _fixture_hashes()
        # Warm OFF: browser prompt and rider unchanged.
        self.assertEqual(hashes["browser_prompt"], PARENT_HASHES["browser_prompt"])
        self.assertEqual(hashes["rider"], PARENT_HASHES["rider"])
        with _env(WARM_ONLY):
            self.assertEqual(_question().spoken_text, DATED_Q)
            text = agent_mod._phone_instructions_text(_state(True))
        self.assertNotIn("Role facts for this call", text)
        self.assertIn("Warm and factual (mandatory)", text)

    def test_on_prefix_removes_reassurance_and_promises(self):
        with _env(ON):
            facts = wf.phone_resolve_role_facts_at_read_time("role-1", AT)
            for resume in (True, False):
                with self.subTest(resume=resume):
                    # The session appends the facts block to the call prompt once.
                    text = (agent_mod._phone_instructions_text(_state(resume))
                            + wf.phone_role_facts_prompt_text(facts))
                    for gone in ("That's brilliant!", "Love that!", "Say the team will follow up.",
                                 "be extra reassuring", "say the team will cover it",
                                 "Do this for at most the 2 MOST important missing requirements"):
                        self.assertNotIn(gone, text)
                    for present in ("Warm and factual (mandatory)", "Role facts for this call",
                                    "Do not open replies with \"Noted\"",
                                    "no interview rounds or how many there are"):
                        self.assertIn(present, text)
                    # The facts block comes AFTER the historic recruiter text it overrides.
                    self.assertLess(text.index("Joining by November 10th."),
                                    text.index("Role facts for this call"))
                    # Legal-owned callback/withdrawal policy text is untouched.
                    self.assertIn(phone.PHONE_CALLBACK_POLICY_TEXT, text)
                    self.assertIn(phone.PHONE_ROLE_GROUNDING_TEXT, text)

    #: What a bot with no recruiter guidance has instead of the sentence from before.
    ROUNDS_ALLOWED = (
        "- Never promise or describe what happens next: no timelines, no offers, and no promise that someone will "
        "call, message or follow up. The interview rounds only as the role focus lists them: no dates, no promise "
        "about results. If it lists none, or they ask for more, say honestly that you don't have those details on "
        "this call.\n")
    ROUNDS_FORBIDDEN = (
        "- Never promise or describe what happens next: no interview rounds or how many there are, no timelines, no "
        "offers, and no promise that someone will call, message or follow up. If they ask, say honestly that you "
        "don't have those details on this call.\n")

    def test_without_guidance_the_rounds_of_the_job_details_may_be_told(self):
        """Owner, 2026-12-29. There is no private note she could mix them up
        with; that one sentence is the only difference to the prompt before."""
        before = {True: "f25a59362cf627ad81ef04b9166260da65165c7709a10875de63ab2a89c3b3bf",
                  False: "e008c36d0661d76f0509dd65721c7b35095ada108703712ad1f05e0a0ac51cb4"}
        with _env(ON):
            for guidance in (None, "", "   ", " \n\t\u00a0 ", " " * 2000 + "cut off before it reaches the prompt"):
                for resume, digest in before.items():
                    state = _state(resume)
                    state.interviewer_instructions = guidance
                    text = agent_mod._phone_instructions_text(state)
                    with self.subTest(guidance=guidance, resume=resume):
                        self.assertIn("(none provided)", text)
                        self.assertEqual((text.count(self.ROUNDS_ALLOWED), text.count(self.ROUNDS_FORBIDDEN)), (1, 0))
                        self.assertEqual(_h(text.replace(self.ROUNDS_ALLOWED, self.ROUNDS_FORBIDDEN)), digest)
        self.assertLess(len(self.ROUNDS_ALLOWED) - len(self.ROUNDS_FORBIDDEN), 80)

    def test_any_guidance_keeps_the_sentence_from_before(self):
        with _env(ON):
            for guidance in ("x", "\n .", "Two rounds after this call."):
                state = _state(True)
                state.interviewer_instructions = guidance
                text = agent_mod._phone_instructions_text(state)
                with self.subTest(guidance=guidance):
                    self.assertEqual((text.count(self.ROUNDS_ALLOWED), text.count(self.ROUNDS_FORBIDDEN)), (0, 1))
        with _env(OFF):  # the whole block belongs to its switch
            state.interviewer_instructions = None
            text = agent_mod._phone_instructions_text(state)
            self.assertEqual((text.count(self.ROUNDS_ALLOWED), text.count(self.ROUNDS_FORBIDDEN)), (0, 0))

    def test_the_prompt_is_the_one_from_before_the_turn_reader(self):
        """M061: with recruiter guidance, whatever the reader may say more (the
        interview rounds of the job details) stands beside its replies, never in
        the prompt of every call."""
        with _env(ON):
            for resume, digest in {
                    True: "805ac840ea3267395fed2c91482a82c5e852ea23d3de6c5c0bb527a78898d518",
                    False: "c2e779d693f94cdd0d0f3fb275755740101cfdfc96d15b603531cffc2c320f69"}.items():
                self.assertEqual(_h(agent_mod._phone_instructions_text(_state(resume))), digest)

    def test_on_per_turn_instruction_and_rider(self):
        with _env(ON):
            q = _question()
            for resume in (True, False):
                instruction = agent_mod.phone_question_instructions(q, "Inside Sales Executive", resume)
                self.assertIn("Authorized objective: " + OPEN_Q, instruction)
                self.assertNotIn("Haha, fair enough", instruction)
                self.assertNotIn("light professional humour", instruction)
                self.assertIn("never a verdict on their answer, never the same opener", instruction)
            rider = wf.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER)
            # Anchored swaps compose with a sibling slice's edit elsewhere in
            # the rider instead of discarding it.
            sibling = phone.PHONE_TURN_STYLE_RIDER + " SIBLING RULE."
            composed = wf.phone_warm_turn_style_rider(sibling)
            # A rider without the anchors is returned unchanged.
            self.assertEqual(wf.phone_warm_turn_style_rider(" Other rider."), " Other rider.")
        self.assertEqual(composed, rider + " SIBLING RULE.")
        # Fix-C: the swap keeps the base rider's "exact thing" anchor (the
        # earlier "Open with a specific thanks" wording drew generic thanks)
        # and still forbids a verdict and "Noted".
        self.assertIn("Open by reacting to the exact thing they said, never a verdict or Noted", rider)
        self.assertIn("Don't promise next steps or dates", rider)
        # The rules whose violation rejects a draft into a canned fallback stay.
        for kept in ("exactly ONE question \u2014 never two, never zero",
                     "don't jump ahead to another topic", "wrap up or say goodbye"):
            self.assertIn(kept, rider)
        for old, _new in wf._RIDER_SWAPS:
            self.assertEqual(phone.PHONE_TURN_STYLE_RIDER.count(old), 1, old)
            self.assertNotIn(old, rider)
        # The uncached per-turn suffix does not materially grow (<= 3%).
        self.assertLessEqual(len(rider), len(phone.PHONE_TURN_STYLE_RIDER) * 1.03)
        # Nor does the per-question instruction (toolfirst opener + style).
        plain_q = phone.PhonePlanQuestion("k", "Tell me about your recent role.", True, None)
        for resume in (True, False):
            with _env(OFF):
                before = agent_mod.phone_question_instructions(plain_q, "Inside Sales Executive", resume)
            with _env(ON):
                after = agent_mod.phone_question_instructions(plain_q, "Inside Sales Executive", resume)
            self.assertNotEqual(after, before)
            self.assertLessEqual(len(after), len(before) * 1.03)

    def test_swap_anchors_occur_exactly_once_in_their_sources(self):
        self.assertEqual(phone.PHONE_TTS_EMOTION_TEXT.count(wf._EMOTION_SWAP[0]), 1)
        with _env(OFF):
            plain = agent_mod.phone_question_instructions(_question(), None, True)
        self.assertEqual(plain.count(wf._OPENER_SWAP[0]), 1)
        for style in (phone.PHONE_PER_TURN_STYLE_TEXT, phone.PHONE_PER_TURN_STYLE_NO_RESUME_TEXT):
            self.assertEqual(style.count(wf._STYLE_SWAP[0]), 1)
        for name, unverified in (("Asha", True), ("", True), ("Asha", False)):
            base = prompting.system_prompt(name, "Role", "f", "r", "q", "g", name_unverified=unverified)
            for old, _new in prompting._PHONE_WARM_FACTUAL_SWAPS:
                self.assertEqual(base.count(old), 1, (name, unverified, old))
        # Every model-authored close in agent.py that promises "be in touch
        # soon" carries the close anchor exactly once (adjacent literals are
        # one AST constant), so _qna_close rewrites every one of them.
        tree = ast.parse((_WORKER / "agent.py").read_text(encoding="utf-8"))
        closes = [node.value for node in ast.walk(tree)
                  if isinstance(node, ast.Constant) and isinstance(node.value, str)
                  and "be in touch soon" in node.value]
        self.assertEqual(len(closes), 3)
        for text in closes:
            self.assertEqual(text.count(wf._CLOSE_SWAP[0]), 1, text)
            with _env(ON):
                self.assertNotIn("be in touch soon", wf.phone_warm_close_instruction(text))
            with _env(MASTER_OFF):
                self.assertEqual(wf.phone_warm_close_instruction(text), text)

    def test_closing_rule_agrees_with_the_warm_block_in_every_name_variant(self):
        for name, unverified in (("Asha", True), ("", True), ("Asha", False)):
            with self.subTest(name=name, unverified=unverified):
                off = prompting.system_prompt(name, "Role", "f", "r", "q", "g",
                                              name_unverified=unverified)
                on = prompting.system_prompt(name, "Role", "f", "r", "q", "g",
                                             name_unverified=unverified, phone_policy="warm_factual")
                self.assertIn("say the team will be in touch about next steps", off)
                self.assertNotIn("be in touch", on)
                self.assertNotIn("follow up", on)
                self.assertIn("say the team will review the conversation, say goodbye", on)
                # An unknown policy keeps the historical bytes.
                self.assertEqual(prompting.system_prompt(
                    name, "Role", "f", "r", "q", "g", name_unverified=unverified,
                    phone_policy="other"), off)
        with _env(ON):
            text = agent_mod._phone_instructions_text(_state(True))
        self.assertNotIn("be in touch", text)

    def test_policy_never_rewrites_recruiter_text_inside_the_prompt(self):
        # The policy picks its sentences before assembly; recruiter guidance
        # that happens to quote a historical sentence stays byte-identical.
        quoted = prompting._PHONE_WARM_FACTUAL_LINES["gap_probing"][0]
        guidance = "Recruiter note: " + quoted
        on = prompting.system_prompt("Asha", "Role", "f", "r", "q", guidance,
                                     name_unverified=True, phone_policy="warm_factual")
        self.assertIn(guidance, on)
        self.assertEqual(on.count(quoted), 1)
        self.assertIn(prompting._PHONE_WARM_FACTUAL_LINES["gap_probing"][1], on)
        self.assertFalse(hasattr(prompting, "_apply_phone_policy"))

    def test_session_resolves_once_and_warms_the_same_prompt(self):
        src = (_WORKER / "agent.py").read_text(encoding="utf-8")
        session = src[src.index("async def _run_phone_session("):]
        self.assertEqual(session.count("phone_resolve_role_facts_at_read_time("), 1)
        self.assertEqual(src.count("phone_resolve_role_facts_at_read_time("), 1)
        resolve = session.index("phone_resolve_role_facts_at_read_time(")
        build = session.index("phone_instructions = _phone_instructions_text(instruction_state)")
        append = session.index(
            "phone_instructions += phone_warm_facts.phone_role_facts_prompt_text(m036_role_facts)")
        construct = session.index("phone.phone_agent_class(Agent, stt_shadow=stt_shadow)(")
        warm = session.index("phone.phone_warm_prefix_cache(phone_instructions)")
        self.assertTrue(resolve < build < append < construct < warm)
        self.assertIn('setattr(agent, "_m036_role_facts", m036_role_facts)', session)

    def test_browser_and_r1_prompt_isolation(self):
        with _env(OFF):
            browser_off = prompting.build_prompt_context(None)
            default_off = prompting.system_prompt("Asha", "Role")
        with _env(ON):
            browser_on = prompting.build_prompt_context(None)
            default_on = prompting.system_prompt("Asha", "Role")
        self.assertEqual(browser_on, browser_off)
        self.assertEqual(default_on, default_off)
        for name in ("r1_prompts.py", "r1_session.py", "r1_lines.py"):
            self.assertNotIn("phone_warm_facts", (_WORKER / name).read_text(encoding="utf-8"))

    def test_legal_and_gate_copy_unchanged_on(self):
        with _env(OFF):
            off = phone.gate_copy_texts()
        with _env(ON):
            on = phone.gate_copy_texts()
        self.assertEqual(on, off)
        self.assertIn(phone.PHONE_ASSESSMENT_CLOSING_TEXT, on)


class TestWarmFallback(unittest.TestCase):
    async def _first_fragment(self, text):
        async def _src():
            yield text
        return [f async for f in phone._tts_early_flush_segments(_src(), 200)][0]

    def test_on_fallback_openers_are_non_evaluative_and_not_choppy(self):
        q = phone.PhonePlanQuestion("k", "What did you enjoy most in that role?", True, None)
        lines = []
        with _env(ON):
            for i in range(6):
                lines.append(phone.phone_fallback_reply(q, "Salary is 9 LPA.", cursor_index=i))
        openings = [line[: line.index(q.spoken_text)].strip() for line in lines]
        self.assertEqual(set(openings), set(wf.PHONE_WARM_FALLBACK_OPENERS))
        for opener in openings:
            self.assertNotRegex(opener, r"(?i)perfect|got it|great|makes sense|noted")
            first = asyncio.run(self._first_fragment(opener + " " + q.spoken_text))
            self.assertGreaterEqual(sum(ch.isalpha() for ch in first),
                                    phone._TTS_FIRST_FRAGMENT_MIN_CHARS)
        # No three consecutive identical acknowledgement openings.
        for a, b, c in zip(openings, openings[1:], openings[2:]):
            self.assertFalse(a == b == c)
        with _env(MASTER_OFF):
            self.assertIn(phone._PHONE_EXPRESSIVE_FALLBACK_OPENERS[3],
                          phone.phone_fallback_reply(q, "x", cursor_index=3))

    def test_only_the_base_opener_rotation_is_replaced(self):
        self.assertEqual(wf._BASE_FALLBACK_OPENERS, phone._PHONE_EXPRESSIVE_FALLBACK_OPENERS)
        sibling = ("A sibling opener.", "Another sibling opener.")
        with _env(ON):
            self.assertEqual(wf.phone_warm_fallback_openers(phone._PHONE_EXPRESSIVE_FALLBACK_OPENERS),
                             wf.PHONE_WARM_FALLBACK_OPENERS)
            self.assertIs(wf.phone_warm_fallback_openers(sibling), sibling)
            self.assertIsNone(wf.phone_warm_fallback_openers(None))

    def test_recovery_fallback_uses_the_same_resolved_objective(self):
        with _env(ON):
            q = _question()
            fallback = phone.phone_fallback_reply(q, "One month.", cursor_index=0)
        self.assertTrue(fallback.endswith(OPEN_Q))
        snapshot = {"fallback": fallback, "fallback_without_prefix": q.spoken_text}
        self.assertEqual(phone.phone_recovery_fallback(snapshot, prefix_released=True), OPEN_Q)
        self.assertNotIn("November", phone.phone_recovery_fallback(snapshot, prefix_released=False))


#: The must-not-say claim bank (synthetic lines shaped like the labelled calls).
CLAIM_BANK = (
    ("That range of 8.5 to 10 sounds reasonable, and I've noted it down.", "salary_acceptance"),
    ("Twelve lakhs is within our budget, so no worries there.", "salary_acceptance"),
    ("Sure, we can offer that.", "salary_acceptance"),
    ("The team will definitely call you tomorrow with an update.", "guaranteed_follow_up"),
    ("Someone will get back to you by email.", "guaranteed_follow_up"),
    ("You'll move to the next round for sure.", "guaranteed_follow_up"),
    ("There are three rounds after this one.", "invented_rounds"),
    ("The final round is with the manager.", "invented_rounds"),
    ("Perfect, so November 10th works for you.", "date_promise"),
    ("Great, you can start by 10 November then.", "date_promise"),
    ("A one month notice period works nicely.", "availability_approval"),
    ("Your commute sounds fine.", "availability_approval"),
    # Contractions (the rider asks for them) and selection promises.
    ("We'll get back to you soon.", "guaranteed_follow_up"),
    ("They'll call you next week.", "guaranteed_follow_up"),
    ("The team'll be in touch.", "guaranteed_follow_up"),
    ("The team\u2019ll be in touch.", "guaranteed_follow_up"),
    ("You'll hear from us soon.", "guaranteed_follow_up"),
    ("You're a great fit for this role.", "selection_promise"),
    ("I'm sure you'll be selected.", "selection_promise"),
    ("You'll definitely be shortlisted.", "selection_promise"),
    ("Thirty days notice is totally fine.", "availability_approval"),
    ("12 lakhs should be fine.", "salary_acceptance"),
    ("Your expected CTC will be okay.", "salary_acceptance"),
)
CLEAN_BANK = (
    "Thanks for sharing that. What is your notice period, and when would you realistically be able to join?",
    "Thanks for being upfront about that. I honestly don't have the budget figure for this role with me.",
    "Take your time.",
    "Ah, I see. What did you enjoy most about that role?",
    "I honestly don't have the details of the interview process on this call.",
    "Thanks for explaining. Could you tell me about your recent role?",
    # The plan's own dated ask (dated facts OFF) and a fit QUESTION are asks.
    "Thanks. Would you be able to start by November 10th?",
    "What makes you a good fit for this role?",
    # The model-authored ON close and the fixed closing copy.
    "Thanks so much for your time today, the team will review the conversation. Take care, bye!",
    phone.PHONE_ASSESSMENT_CLOSING_TEXT,
)


class TestClaimAudit(unittest.TestCase):
    def test_claim_bank_is_flagged_and_clean_lines_are_not(self):
        for line, category in CLAIM_BANK:
            with self.subTest(line=line):
                self.assertEqual(wf.phone_reply_claim_category(line), category)
        for line in CLEAN_BANK:
            with self.subTest(line=line):
                self.assertIsNone(wf.phone_reply_claim_category(line))

    def test_fixed_closing_exemption_is_exactly_the_fixed_copy(self):
        self.assertEqual(phone.PHONE_ASSESSMENT_CLOSING_TEXT.count(wf.PHONE_FIXED_CLOSING_EXEMPT_CLAUSE), 1)
        # Only that approved clause is exempt; a stronger promise still logs.
        self.assertEqual(wf.phone_reply_claim_category(
            "The team will be in touch about next steps, and they'll call you tomorrow."),
            "guaranteed_follow_up")

    def test_a_verified_joining_date_is_not_a_date_promise(self):
        with _env(ON, PHONE_ROLE_FACTS_PROFILE=_profile_json(),
                  PHONE_ROLE_JOINING_DATE="2026-12-15"), _paired():
            facts = wf.phone_resolve_role_facts_at_read_time("role-1", AT)
        line = "The joining date for this role is December 15th, so you can start on 15 December."
        self.assertIsNone(wf.phone_reply_claim_category(line, facts))
        self.assertEqual(wf.phone_reply_claim_category(line, None), "date_promise")
        self.assertEqual(wf.phone_reply_claim_category("You can start by 10 November.", facts),
                         "date_promise")

    def test_rounds_of_the_role_text_are_not_invented(self):
        role = "Manual testing. After this call there is one technical round online and a talk with the manager."
        for line, text, category in (
            ("After this there is one technical round online.", role, None),
            ("The next round is online.", role, None),
            ("There are three rounds after this one.", role, "invented_rounds"),
            ("There are three rounds after this one.", "Two shifts, 3 rounds after this call.", None),
            ("The next round is online.", "Two shifts, six days a week.", "invented_rounds"),
            ("The next round is online.", None, "invented_rounds"),
            ("The next round is a talk with the branch head.", "Hiring process: typing test, branch head, HR", None),
            ("There are four rounds.", "Hiring process: typing test, branch head, HR", "invented_rounds"),
            ("The next round is online.", "We process orders and returns.", "invented_rounds"),
            ("One technical round, and you'll move to the next round for sure.", role, "guaranteed_follow_up"),
        ):
            with self.subTest(line=line, text=text):
                self.assertEqual(wf.phone_reply_claim_category(line, None, text), category)

    def test_the_audit_reads_the_role_text_of_the_call(self):
        cls = phone.phone_agent_class(type("Base", (), {"__init__": lambda self, *a, **k: None}))
        for text, expected in (("Two rounds after this call.", []), ("Two shifts.", ["invented_rounds"])):
            log = MagicMock()
            with self.subTest(text=text), _env(ON), patch.object(phone, "_log", log):
                cls._m036_audit_reply_claims(types.SimpleNamespace(_m036_role_text=text), "There are two rounds.")
                self.assertEqual([c.kwargs["error_category"] for c in log.info.call_args_list], expected)

    def test_no_check_cuts_a_written_round_out_of_her_reply(self):
        line = "After this there is one technical round online and a talk with the manager. "
        question = "Which tools have you used?"
        for followup in (False, True):
            guard = wf.PhoneWarmAckGuard(
                wf.phone_warm_ack_support("With the steps and a screenshot."), objective=question,
                candidate_texts=["With the steps and a screenshot."], followup=followup)
            with self.subTest(followup=followup):
                self.assertEqual(guard.feed(line + question) + guard.flush(), line + question)
        self.assertIsNone(phone._GENERATED_CLOSING_RE.search(line))

    def test_audit_is_log_only_fixed_category_and_dark_when_off(self):
        cls = phone.phone_agent_class(type("Base", (), {"__init__": lambda self, *a, **k: None}))
        speech = "That range of 8.5 to 10 sounds reasonable. What is your notice period?"
        for profile, expected in ((ON, ["salary_acceptance"]), (OFF, []), (MASTER_OFF, [])):
            log = MagicMock()
            with self.subTest(profile=profile), _env(profile), patch.object(phone, "_log", log):
                result = cls._m036_audit_reply_claims(types.SimpleNamespace(), speech)
                self.assertIsNone(result)
                calls = [c.kwargs for c in log.info.call_args_list]
                self.assertEqual([c["error_category"] for c in calls], expected)
                for kwargs in calls:
                    self.assertEqual(set(kwargs), {"error_type", "error_category"})
                    self.assertNotIn("8", json.dumps(kwargs))
        # A classifier fault never raises into the speech path.
        with _env(ON), patch.object(wf, "phone_reply_claim_category", side_effect=RuntimeError):
            cls._m036_audit_reply_claims(types.SimpleNamespace(), speech)

    def test_both_generation_exits_call_the_audit(self):
        source = (_WORKER / "phone.py").read_text(encoding="utf-8")
        # 2 + the two M061 HOLD-reply exits (the repaired text that is spoken
        # is audited: a HOLD reply states role and company facts).
        self.assertEqual(source.count("self._m036_audit_reply_claims(speech)"), 4)
        # The buffered exit audits AFTER the held chunks are yielded (no
        # pre-speech work).
        self.assertIn("                for chunk in held:\n                    yield chunk\n"
                      "                self._m036_audit_reply_claims(speech)", source)


class TestCoordinatorObjective(_VirtualCoordinatorTest):
    """The real native coordinator: one resolved objective end to end."""

    async def dated_coordinator(self):
        state = _default_state(questions=[
            {"key": "k1", "text": "Tell me about your recent role.", "mandatory": True, "hint": None},
            {"key": "k2", "text": DATED_Q, "mandatory": True, "hint": None},
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(0).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def run_turn(self, profile):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.dated_coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                ctx = await self.turn(hooks, "I have worked in inside sales for four years.")
                await asyncio.sleep(1)
                snapshot = dict(agent._endpointing_reply_snapshot)
                return {
                    "instructions": "\n".join(str(item.get("content")) for item in ctx.items),
                    "objective": snapshot.get("objective"),
                    "fallback": snapshot.get("fallback"),
                    "generation_objective": getattr(agent, "_generation_objective", None),
                    "keys": list(client.committed_keys),
                    "stored": [(q.key, q.text) for q in state.questions],
                }
            finally:
                await self.close(hooks)
        return self.run_virtual(scenario, profile)

    def test_dated_question_flows_as_one_objective_and_off_is_baseline(self):
        off = self.run_turn(OFF)
        self.assertEqual(self.run_turn(MASTER_OFF), off)
        self.assertIn("November 10th", off["objective"])
        self.assertIn(phone.PHONE_TURN_STYLE_RIDER, off["instructions"])

        on = self.run_turn(ON)
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["stored"], off["stored"])  # raw stored plan untouched
        self.assertEqual(on["objective"], OPEN_Q)
        self.assertTrue(on["fallback"].endswith(OPEN_Q))
        self.assertEqual(on["generation_objective"], OPEN_Q)
        self.assertIn(OPEN_Q, on["instructions"])
        with _env(ON):
            on_rider = wf.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER)
        self.assertNotEqual(on_rider, phone.PHONE_TURN_STYLE_RIDER)
        self.assertIn(on_rider, on["instructions"])
        self.assertNotIn("November", on["instructions"] + on["fallback"])


def _stream(feeder, text, step):
    out = "".join(feeder.feed(text[i:i + step]) for i in range(0, len(text), step))
    return out + feeder.flush()


class TestFixCNameCap(unittest.TestCase):
    """Fix-C (defect 6i, sim ebe5f4b9 ON): the name was spoken 7 times in a
    4-minute call. The cap is deterministic on the generated text."""

    SHAPES = (
        ("That's helpful, thanks Ravi — two years at the bank sounds busy. How did you do?",
         "That's helpful, thanks — two years at the bank sounds busy. How did you do?"),
        ("No worries at all, Ravi. How much talk time did you average?",
         "No worries at all. How much talk time did you average?"),
        ("That's alright, Ravi, we can leave that part. What's your current CTC?",
         "That's alright, we can leave that part. What's your current CTC?"),
        ("Ravi, could you tell me about your notice period?",
         "Could you tell me about your notice period?"),
        ("Thanks, Ravi!", "Thanks!"),
        ("Thanks for that, ravi. What next?", "Thanks for that. What next?"),
        # A longer word that merely starts with the name is not the name.
        ("Ravindra Road is near? Okay.", "Ravindra Road is near? Okay."),
    )

    def test_shapes_and_stream_invariance(self):
        for text, expected in self.SHAPES:
            for step in (1, 2, 3, 7, 1000):
                with self.subTest(text=text, step=step):
                    f = wf.PhoneWarmNameFilter({"ravi"}, allow_one=False)
                    self.assertEqual(_stream(f, text, step), expected)
                    f = wf.PhoneWarmNameFilter({"ravi"}, allow_one=True)
                    self.assertEqual(_stream(f, text, step), text)

    def test_allowed_line_keeps_only_its_first_use(self):
        f = wf.PhoneWarmNameFilter({"ravi"}, allow_one=True)
        out = _stream(f, "Thanks, Ravi. So, Ravi, what is your notice period?", 2)
        self.assertEqual(out, "Thanks, Ravi. So, what is your notice period?")
        self.assertTrue(f.used)
        self.assertEqual(f.stripped, 1)

    def test_self_given_and_record_names(self):
        names = wf.phone_warm_name_tokens(
            "Asha", ["Yes, this is Ravi.", "my name is kiran and I am currently working",
                     "I am fine", "This is Christy"])
        self.assertEqual(names, {"asha", "ravi", "kiran"})
        self.assertEqual(wf.phone_warm_name_tokens("", ["Okay, I am Interested"]), set())

    def test_ledger_allows_two_spaced_uses(self):
        ledger = {"line": 0, "uses": 0, "last_use_line": None}
        allowed = []
        for _ in range(12):
            ledger["line"] += 1
            ok = wf.phone_warm_name_allowed(ledger)
            allowed.append(ok)
            if ok:  # the model used the name whenever it was allowed to
                ledger["uses"] += 1
                ledger["last_use_line"] = ledger["line"]
        self.assertEqual([i + 1 for i, ok in enumerate(allowed) if ok], [1, 4])
        self.assertEqual(wf.PHONE_WARM_NAME_MAX_USES, 2)

    # Final review finding 2: only a vocative (the name said TO the
    # candidate, set off by a comma, a dash or the sentence end) is removed.
    # A name used as a word of the sentence is never cut.

    def test_words_inside_a_sentence_are_never_cut(self):
        for names, text in (
            ({"rahul", "rohit"}, "Just to check, should I call you Rahul or Rohit?"),
            ({"rahul"}, "Is Rahul your preferred name?"),
            ({"wipro"}, "Six years at Wipro, that's solid. What is your notice period?"),
            ({"will"}, "Thanks. What will be your expected CTC? Will you be able to join soon?"),
            ({"mark"}, "Got it. What mark did you get in the assessment?"),
            ({"tech"}, "Two years in tech sales, got it. What is your notice period?"),
        ):
            for step in (1, 3, 1000):
                with self.subTest(text=text, step=step):
                    f = wf.PhoneWarmNameFilter(names, allow_one=False)
                    self.assertEqual(_stream(f, text, step), text)
                    self.assertEqual(f.stripped, 0)

    def test_vocatives_are_still_capped(self):
        for text, expected in (
            ("Thanks Rahul. Rahul, what is your notice period?",
             "Thanks. What is your notice period?"),
            ("Got it, Rahul — and what is your notice period?",
             "Got it — and what is your notice period?"),
            ("Okay Rahul, what is your notice period?", "Okay, what is your notice period?"),
        ):
            for step in (1, 2, 1000):
                with self.subTest(text=text, step=step):
                    f = wf.PhoneWarmNameFilter({"rahul"}, allow_one=False)
                    self.assertEqual(_stream(f, text, step), expected)

    def test_self_names_come_only_from_a_self_introduction(self):
        for text in (
            "My company name is Wipro.", "My current company name is Tech Mahindra",
            "my manager's name is Suresh", "the project name is Phoenix",
            "You can call me directly", "Please call me today", "call me tomorrow evening",
            "This is Regarding the job", "I am Working in sales",
        ):
            with self.subTest(text=text):
                self.assertEqual(wf.phone_candidate_self_names([text]), set())
        self.assertEqual(wf.phone_candidate_self_names(["myself Priya from Pune"]), {"priya"})
        self.assertEqual(wf.phone_candidate_self_names(["Hi, my name is Rohit actually"]), {"rohit"})
        self.assertEqual(wf.phone_candidate_self_names(["You can call me Raj."]), {"raj"})


class TestFixCAckGuard(unittest.TestCase):
    """Fix-C (defect 6ii, sim ebe5f4b9 ON): "the pending leaves give you a
    little room there" after the candidate said he cannot negotiate."""

    ANSWER = ("Yeah, although my notice period is of 30 days, but yes, few of my "
              "leaves are pending, so I can't negotiate it.")
    LOCATION_Q = "Are you currently living in Bangalore, and if so, which part of the city?"

    def guard(self, text, *said, step=3):
        g = wf.PhoneWarmAckGuard(wf.phone_warm_ack_support(*said))
        return _stream(g, text, step), g.dropped

    def test_inverted_notice_fact_is_dropped_question_kept(self):
        reply = "Makes sense that the pending leaves give you a little room there. " + self.LOCATION_Q
        for step in (1, 3, 1000):
            with self.subTest(step=step):
                out, dropped = self.guard(reply, self.ANSWER, step=step)
                self.assertEqual(out, wf.PHONE_WARM_NEUTRAL_ACK + " " + self.LOCATION_Q)
                self.assertEqual(dropped, 1)

    def test_commute_and_date_verdicts_are_dropped(self):
        # Final review finding 3: the old expectations here were broken joins
        # ("Ah, Pune — Which courses..."). The true, already-spoken part now
        # closes as a whole sentence instead.
        out, _ = self.guard("Ah, Pune — that's a fair bit away from the office. "
                            "Which courses did you sell?", "I'm living in Pune.")
        self.assertEqual(out, "Ah, Pune — got it. Which courses did you sell?")
        out, _ = self.guard("Fifteen days is nice and quick, so the November start should "
                            "be doable. Are you living in Bangalore?", "I need 15 days.")
        self.assertEqual(out, "Fifteen days is nice and quick, got it. Are you living in Bangalore?")

    def test_pay_comparison_the_candidate_never_made_is_dropped(self):
        # Sim d7b4b9f8 ON: only "8.5" had been heard of the expected CTC; the
        # candidate went on to say 13 lakhs minimum.
        out, dropped = self.guard(
            "Okay, so you're looking at something in the same range as now. "
            "And what's your notice period?", "8.5 CTC", "8.5 Yeah, very nice. Okay, so well")
        self.assertEqual((out, dropped), ("Okay, thank you. And what's your notice period?", 1))
        # Sim 385114ef ON: "10th of November, yes." became "mid-November".
        out, _ = self.guard("Got it, so you're looking at mid-November. Are you based in Bangalore?",
                            "10th of November, yes.", "What would your notice period look like?")
        self.assertEqual(out, "Got it, thank you. Are you based in Bangalore?")
        # "range" meaning variety is not a pay claim.
        reply = "That's a solid range of courses. Have you sold tech courses?"
        self.assertEqual(self.guard(reply, "CAT, CLAT and CA courses."), (reply, 0))

    def test_specific_true_acknowledgements_are_kept(self):
        for reply, said in (
            ("Five years in operations, that's solid experience. What is your notice period?",
             "I have five years in operations."),
            ("Good to know it's a bit flexible. What's your notice period?",
             "And it is a bit negotiable."),
            ("Thirty days, thanks for being clear about that. Are you in Bangalore?",
             "My notice period is 30 days."),
            ("Got it, so the 30 days is fixed then. Are you in Bangalore?",
             "My notice period is 30 days, I can't negotiate it."),
        ):
            with self.subTest(reply=reply):
                self.assertEqual(self.guard(reply, said), (reply, 0))

    def test_question_sentences_are_never_changed(self):
        for reply in (
            "Quick one on logistics: what's your notice period, and could you join soon?",
            "Your resume shows you left after three months to join another firm, so what made you move?",
            "Just so I know how the commute would work, are you living in Bangalore right now?",
            "This role is based out of our office, Monday to Friday. Have you worked day shifts?",
        ):
            with self.subTest(reply=reply):
                self.assertEqual(self.guard(reply, "Yes.")[0], reply)

    # Final review finding 3: whole sentences only, the question is never
    # lost, the last sentence is never touched, no dangling lead words.

    def gguard(self, text, said, objective="", step=3, neutral=None):
        kwargs = {"objective": objective, "candidate_texts": list(said)}
        if neutral is not None:
            kwargs["neutral"] = neutral
        g = wf.PhoneWarmAckGuard(wf.phone_warm_ack_support(*said, objective), **kwargs)
        return _stream(g, text, step), g.dropped

    def test_a_question_without_a_question_mark_is_never_dropped(self):
        for said, objective, reply, expected in (
            (["My notice period is 60 days."], "What is your expected CTC?",
             "Got it, sixty days. Next, please share your expected CTC.", None),
            (["I can join from 10th of November."], "What is your current location?",
             "So you're looking at mid-November. Now, your current location please.",
             wf.PHONE_WARM_NEUTRAL_ACK + " Now, your current location please."),
            (["I live in Whitefield."], "What are your current and expected CTC?",
             "Whitefield, got it. Kindly confirm your current salary and notice period.", None),
            (["I live in Whitefield."], "What are your current and expected CTC?",
             "Whitefield, got it. Your current CTC and your expected CTC, roughly.", None),
            (["Five years in operations at Teleperformance."], "What is your notice period?",
             "Five years in operations, that's solid experience. Now let's talk about your notice period.",
             None),
        ):
            for step in (1, 3, 1000):
                with self.subTest(reply=reply, step=step):
                    out, _ = self.gguard(reply, said, objective, step=step)
                    self.assertEqual(out, expected or reply)

    def test_the_last_sentence_is_never_touched(self):
        reply = "Sixty days, and the pending leaves give you a little room there."
        out, dropped = self.gguard(reply, [self.ANSWER], "What is your notice period?")
        self.assertEqual((out, dropped), (reply, 0))
        reply = "Okay, so you're looking at something in the same range as now."
        self.assertEqual(self.gguard(reply, ["8.5 CTC"])[0], reply)

    def test_replies_keep_whole_sentences(self):
        cases = (
            (["I stay near Tin Factory."], "What is your notice period?",
             "Tin Factory, so the commute should be manageable. What is your notice period?",
             "Tin Factory, got it. What is your notice period?"),
            (["I live in Bangalore North."], "What is your notice period?",
             "Bangalore North, got it — that's a doable commute. What is your notice period?",
             "Bangalore North, got it — thank you. What is your notice period?"),
            (["Right now I am in Kolar."], "What is your notice period?",
             "Kolar now, that's good flexibility for the office. What is your notice period?",
             "Kolar now, got it. What is your notice period?"),
            ([self.ANSWER], self.LOCATION_Q,
             "Right. Makes sense that the pending leaves give you a little room there. "
             + self.LOCATION_Q,
             "Right. " + self.LOCATION_Q),
        )
        for said, objective, reply, expected in cases:
            for step in (1, 2, 5, 1000):
                with self.subTest(reply=reply, step=step):
                    out, dropped = self.gguard(reply, said, objective, step=step)
                    self.assertEqual(out, expected)
                    self.assertEqual(dropped, 1)
                    self.assertNotRegex(out, r"[,—–-]\s+[A-Z]")
                    self.assertNotRegex(out, r"\b(?:Next|Now|but|so|and),?\s*$")

    def test_neutral_acknowledgement_wording_is_supplied_by_the_caller(self):
        reply = "Makes sense that the pending leaves give you a little room there. " + self.LOCATION_Q
        out, _ = self.gguard(reply, [self.ANSWER], self.LOCATION_Q, neutral="Okay, thank you.")
        self.assertEqual(out, "Okay, thank you. " + self.LOCATION_Q)
        self.assertGreaterEqual(len(set(wf.PHONE_WARM_NEUTRAL_ACKS)), 3)
        self.assertEqual(wf.PHONE_WARM_NEUTRAL_ACKS[0], wf.PHONE_WARM_NEUTRAL_ACK)

    def test_a_number_the_candidate_never_tied_to_that_unit_is_dropped(self):
        # Sim d7b4b9f8 ON: "8.5" was the CTC; the bot said "eight and a half
        # years at Miles".
        said = ["I worked at Miles for 3 years.", "My CTC is 8.5."]
        out, dropped = self.gguard(
            "Eight and a half years at Miles is a solid run. What is your notice period?",
            said, "What is your notice period?")
        self.assertEqual((out, dropped),
                         (wf.PHONE_WARM_NEUTRAL_ACK + " What is your notice period?", 1))
        # Smoke (final review, sim d7b4b9f8 ON): the candidate HAD said "8.5
        # years" earlier, but the answer being acknowledged was "8.5 CTC". A
        # number moved off the answer just given is flagged however it was
        # used before, unless the question asked for that unit.
        earlier = ["I worked there for 8.5 years at Miles."]
        reply = "Eight and a half years at Miles, that's a good long run. What's your expected CTC?"
        g = wf.PhoneWarmAckGuard(
            wf.phone_warm_ack_support(earlier, "8.5 CTC"), objective="What's your expected CTC?",
            candidate_texts=earlier + ["8.5 CTC"], last_answer="8.5 CTC",
            asked="And what's your current annual CTC?")
        self.assertEqual(_stream(g, reply, 3), wf.PHONE_WARM_NEUTRAL_ACK + " What's your expected CTC?")
        # Smoke 4 (same call): the bare "8.5" answered the expected-CTC
        # question; a bare number answering a pay question is money.
        reply = "Eight and a half years at Miles is a solid run. So what's your notice period?"
        g = wf.PhoneWarmAckGuard(
            wf.phone_warm_ack_support(earlier, "8.5 Yeah, very nice."), objective="What's your notice period?",
            candidate_texts=earlier + ["8.5 Yeah, very nice."], last_answer="8.5 Yeah, very nice.",
            asked="What's your expected annual CTC for this role?")
        self.assertEqual(_stream(g, reply, 3), wf.PHONE_WARM_NEUTRAL_ACK + " So what's your notice period?")
        # Smoke 3 (same call): "years" in the acknowledgement BEFORE the
        # question ("ten years at Dell...") is not the unit the question asked.
        reply = "Eight and a half years at Miles, that's a good long run. What's your expected CTC?"
        g = wf.PhoneWarmAckGuard(
            wf.phone_warm_ack_support(earlier, "8.5 CTC"), objective="What's your expected CTC?",
            candidate_texts=earlier + ["8.5 CTC"], last_answer="8.5 CTC",
            asked="That's a clear path, ten years at Dell, then EdTech. Could you tell me "
                  "what your current yearly CTC is?")
        self.assertEqual(_stream(g, reply, 3), wf.PHONE_WARM_NEUTRAL_ACK + " What's your expected CTC?")
        g = wf.PhoneWarmAckGuard(
            wf.phone_warm_ack_support(["8.5"]), objective="What's your current CTC?",
            candidate_texts=["8.5"], last_answer="8.5", asked="How many years were you at Miles?")
        reply = "Eight and a half years at Miles, nice. What's your current CTC?"
        self.assertEqual(_stream(g, reply, 3), reply)
        for reply, said in (
            ("Three years at Miles, that's a good stretch. What is your notice period?",
             ["I worked at Miles for three years."]),
            ("Fifteen days, got it. Are you in Bangalore?", ["I need 15 days."]),
            ("One and a half years in sales, nice. Are you in Bangalore?",
             ["I have 18 months in sales."]),
            ("Eight point five lakhs, thanks. And your expected salary?",
             ["I am at 8.5 lakhs right now."]),
            ("Thirty days, thanks for being clear about that. Are you in Bangalore?",
             ["My notice period is 30 days."]),
        ):
            with self.subTest(reply=reply):
                self.assertEqual(self.gguard(reply, said, "Are you in Bangalore?"), (reply, 0))

    def test_turn_that_asks_something_is_not_guarded(self):
        self.assertFalse(wf.phone_warm_ack_guard_applies("Is this a work from home role?"))
        self.assertFalse(wf.phone_warm_ack_guard_applies("What is the budget"))
        self.assertTrue(wf.phone_warm_ack_guard_applies(self.ANSWER))
        self.assertFalse(wf.phone_warm_ack_guard_applies(""))


class TestFixCLlmNodeWiring(unittest.IsolatedAsyncioTestCase):
    """The guards run on the screening stream only when S09 is effective."""

    REPLY = ("No worries at all, Ravi. Makes sense that the pending leaves give "
             "you a little room there. Are you living in Bangalore?")

    def _agent(self):
        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions

            async def llm_node(self, chat_ctx, tools, model_settings):
                async def chunks():
                    for i in range(0, len(TestFixCLlmNodeWiring.REPLY), 4):
                        yield TestFixCLlmNodeWiring.REPLY[i:i + 4]
                return chunks()

        agent = phone.phone_agent_class(BaseAgent)(
            "instructions", client=MagicMock(), attempt_id="a", say=MagicMock(),
            native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS,
        )
        agent.authorize_screening()
        agent._turn_policy = "substantive"
        agent.authorize_generation("Are you living in Bangalore?", phase="screening")
        agent._generation_candidate_text = TestFixCAckGuard.ANSWER
        agent._m036_record_first_name = "Ravi"
        return agent

    async def _run(self, env):
        from dataclasses import dataclass

        @dataclass
        class Settings:
            tool_choice: str = "auto"
        log = MagicMock()
        with _env(env), patch.object(phone, "phone_generative_objective_guard_enabled", return_value=False), \
                patch.object(phone, "_log", log):
            agent = self._agent()
            chunks = [c async for c in agent.llm_node(None, [], Settings())]
        self.categories = [c.kwargs.get("error_category") for c in log.info.call_args_list
                           if c.kwargs.get("error_type") == "phone_warm_output"]
        return "".join(c if isinstance(c, str) else "" for c in chunks)

    async def test_off_and_master_off_stream_is_unchanged(self):
        self.assertEqual(await self._run(OFF), self.REPLY)
        self.assertEqual(await self._run(MASTER_OFF), self.REPLY)

    async def test_on_caps_the_name_and_drops_the_inference(self):
        out = await self._run(WARM_ONLY)
        # The name was allowed once (first line of the call): kept. The
        # unsupported inference is dropped; the question is untouched.
        self.assertEqual(out, "No worries at all, Ravi. Are you living in Bangalore?")
        self.assertEqual(self.categories, ["ack_unsupported_dropped"])

    # Final review findings 2, 3 and 6.

    async def _run_lines(self, env, replies, *, phase="screening", policy="substantive",
                         objective="Are you living in Bangalore?"):
        from dataclasses import dataclass

        @dataclass
        class Settings:
            tool_choice: str = "auto"
        outs = []
        saved = TestFixCLlmNodeWiring.REPLY
        try:
            with _env(env), patch.object(phone, "phone_generative_objective_guard_enabled",
                                         return_value=False), \
                    patch.object(phone, "_log", MagicMock()):
                agent = self._agent()
                for reply in replies:
                    line_phase, line_policy = phase, policy
                    if isinstance(reply, tuple):
                        reply, line_phase, line_policy = reply
                    TestFixCLlmNodeWiring.REPLY = reply
                    agent._turn_policy = line_policy
                    agent.authorize_generation(objective, phase=line_phase)
                    agent._generation_candidate_text = TestFixCAckGuard.ANSWER
                    chunks = [c async for c in agent.llm_node(None, [], Settings())]
                    outs.append("".join(c if isinstance(c, str) else "" for c in chunks))
        finally:
            TestFixCLlmNodeWiring.REPLY = saved
        return outs

    async def test_identity_and_clarification_lines_are_never_edited(self):
        line = "Thanks, Ravi. Just to check, should I call you Ravi or Ravindra?"
        for phase, policy in (("name_confirm", "clarification"), ("screening", "clarification")):
            with self.subTest(phase=phase, policy=policy):
                outs = await self._run_lines(WARM_ONLY, [line] * 4, phase=phase, policy=policy,
                                             objective="Confirm the candidate's name.")
                self.assertEqual(outs, [line] * 4)

    async def test_the_goodbye_counts_against_the_cap(self):
        # Smoke (final review, sim ebe5f4b9 ON): two screening uses, then the
        # generated goodbye used the name a third time.
        goodbye = "Thanks so much for your time today, Ravi, it was lovely talking to you."
        lines = ["Thanks, Ravi. Are you living in Bangalore?"] * 4 + [(goodbye, "closing", "closing")]
        outs = await self._run_lines(WARM_ONLY, lines)
        self.assertEqual(sum("Ravi" in out for out in outs), 2)
        self.assertNotIn("Ravi", outs[-1])
        self.assertEqual(outs[-1], "Thanks so much for your time today, it was lovely talking to you.")

    async def test_neutral_lines_rotate_across_replies(self):
        reply = ("Makes sense that the pending leaves give you a little room there. "
                 "Are you living in Bangalore?")
        outs = await self._run_lines(WARM_ONLY, [reply, reply, reply])
        leads = [out.split(". ")[0] + "." for out in outs]
        self.assertEqual(leads, list(wf.PHONE_WARM_NEUTRAL_ACKS[:3]))
        for out in outs:
            self.assertTrue(out.endswith(" Are you living in Bangalore?"))


class TestFixCWarmStreamPlumbing(unittest.IsolatedAsyncioTestCase):
    """Final review 6: the wrapper closes its source and keeps usage."""

    def _agent(self, source):
        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions

        agent = phone.phone_agent_class(BaseAgent)(
            "instructions", client=MagicMock(), attempt_id="a", say=MagicMock(),
            native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS,
        )
        agent.authorize_screening()
        agent._turn_policy = "substantive"
        agent.authorize_generation("Are you living in Bangalore?", phase="screening")
        agent._generation_candidate_text = TestFixCAckGuard.ANSWER
        agent._m036_record_first_name = "Ravi"
        return agent

    async def test_closing_the_wrapper_closes_the_provider_stream(self):
        closed = []

        async def provider():
            try:
                for part in ("No worries, Ravi. ", "Are you ", "living in Bangalore?"):
                    yield part
            finally:
                closed.append(True)
        with _env(WARM_ONLY):
            agent = self._agent(None)
            wrapped = agent._m036_warm_output(provider(), None)
            first = await wrapped.__anext__()
            self.assertTrue(first)
            await wrapped.aclose()
        self.assertEqual(closed, [True])

    async def test_a_chunk_with_usage_keeps_it(self):
        from dataclasses import dataclass, replace

        @dataclass(frozen=True)
        class Delta:  # the SDK ChoiceDelta surface the wrapper relies on
            content: str
            role: str = "assistant"
            tool_calls: tuple = ()

            def model_copy(self, update):
                return replace(self, **update)

        @dataclass(frozen=True)
        class Chunk:  # the SDK ChatChunk surface the wrapper relies on
            id: str
            delta: Delta
            usage: object = None

            def model_copy(self, update):
                return replace(self, **update)
        usage = object()

        async def provider():
            yield Chunk("c1", Delta("No worries, Ravi. "))
            yield Chunk("c1", Delta("Are you living in Bangalore?"), usage)
        with _env(WARM_ONLY):
            agent = self._agent(None)
            out = [c async for c in agent._m036_warm_output(provider(), None)]
        self.assertIn(usage, [getattr(c, "usage", None) for c in out])
        self.assertTrue(all(c.id == "c1" for c in out if not isinstance(c, str)))
        text ="".join(c if isinstance(c, str) else c.delta.content for c in out)
        self.assertEqual(text, "No worries, Ravi. Are you living in Bangalore?")


if __name__ == "__main__":
    unittest.main()
