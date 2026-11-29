"""S06 repeat / presence repair: synthetic coordinator matrix. No providers.

Drives the real native coordinator on the S12 virtual clock with in-memory
fakes. OFF traces deliberately keep baseline defects (an unpunctuated
"Hello" advances); ON assertions are separate. Every schedule also proves
master-OFF/child-ON and child-OFF equal the full baseline trace.
"""
from __future__ import annotations

import asyncio
from dataclasses import FrozenInstanceError
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from tests.test_m036_timing_bank import _VirtualCoordinatorTest
from tests.test_phone_gate import _FakeSpeech
from tests import test_phone_overlap_merge as overlap_tests
import agent as agent_mod
import phone_m036_bundle
import phone

FLAG = "PHONE_REPEAT_PRESENCE_REPAIR"
#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment
#: (an all-children-ON run then still compares like with like).
_M036_BASE = {name: "off" for name in phone_m036_bundle.CHILD_NAMES}
ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "off"}
MASTER_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "on"}
CHILD_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "off"}
ANSWER = "I have worked in operations for six years."
LONG_REPEAT = (
    "In my last role I handled about ninety inbound calls a day and whenever a "
    "customer asked me to repeat the plan details I would patiently explain the "
    "pricing again and confirm they understood"
)

CONTROLS = (
    ("Repeat the question again", "repeat"),
    ("repeat the question again.", "repeat"),
    ("sorry I couldn't get you", "repeat"),
    ("Sorry, I couldn't get you?", "repeat"),
    ("Can you repeat the question?", "repeat"),
    ("Could you please say that again", "repeat"),
    ("Pardon?", "repeat"),
    ("Come again", "repeat"),
    ("voice is breaking", "line"),
    ("Your voice is breaking, can you repeat?", "line"),
    ("I can't hear you properly", "line"),
    ("Hello", "presence"),
    ("Hello?", "presence"),
    ("hello.", "presence"),
    ("Hello hello", "presence"),
    ("Hello ma'am, are you there", "presence"),
    ("Can you hear me", "presence"),
    # Affirmatives may lead an explicit repeat / line phrase.
    ("Okay sorry, could you repeat it?", "repeat"),
    ("Yes, your voice is breaking", "line"),
)
#: A greeting mixed with an answer-bearing token may answer a yes/no question.
AFFIRMATIVE_GREETINGS = (
    "Hello, yes",
    "Yes hello",
    "Haan hello",
    "Hello? Yes, yes.",
    "Ok hello",
    "Yes. Hello?",
    "Hello ji",
    "No, hello",
)
NEGATIVES = (
    "Hello, I handled ninety calls a day.",
    "When a customer says can you repeat that, I explain the plan again.",
    LONG_REPEAT,
    "One minute call handling was my main metric.",
    "Yes",
    "Thirty days.",
    "My notice period is 30 days, can you repeat the question?",
    "Can I repeat again?",
    "Yes I can hear you",
    "Okay",
    "Sorry?",
    "I repeat, I have six years in operations.",
    "",
) + AFFIRMATIVE_GREETINGS


class TestRepeatPresenceLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_repeat_presence"}


class TestFlagsAndWiring(unittest.TestCase):
    def test_literal_flags_require_both_trimmed_on(self):
        for master in (None, "", "off", "false", "invalid", "ON", " on "):
            for child in (None, "", "off", "false", "1", "ON", " on "):
                with self.subTest(master=master, child=child), patch.dict(os.environ, {}, clear=True):
                    if master is not None:
                        os.environ["PHONE_M036_BUNDLE"] = master
                    if child is not None:
                        os.environ[FLAG] = child
                    self.assertEqual(
                        phone.phone_repeat_presence_repair_enabled(),
                        master in ("ON", " on ") and child in ("ON", " on "),
                    )

    def test_literal_reads_are_scanner_visible(self):
        source = (Path(phone.__file__)).read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_REPEAT_PRESENCE_REPAIR")', source)
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)  # M036 S11: the one master reader
        self.assertIn('os.getenv("PHONE_M036_BUNDLE")',
                      Path(phone.__file__).with_name("phone_m036_bundle.py").read_text(encoding="utf-8"))

    def test_voice_only_dark_wiring(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        schema = json.loads((root / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][FLAG],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(FLAG, schema["components"]["api"]["variables"])
        self.assertIn(FLAG + "=off", (worker / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(FLAG + ' = "off"', (worker / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(FLAG, (worker / "fly.toml").read_text(encoding="utf-8"))

    def test_browser_and_r1_isolation(self):
        # The flag is read only by phone code; browser/R1 modules never see it.
        worker = Path(__file__).resolve().parents[1]
        for name in ("prompting.py", "r1_session.py", "main.py"):
            path = worker / name
            if path.exists():
                self.assertNotIn(FLAG, path.read_text(encoding="utf-8"), name)

    def test_legal_copy_untouched(self):
        # The leads are not consent / recording / opt-out wording.
        for lead in phone.PHONE_REPEAT_PRESENCE_LEADS.values():
            self.assertNotIn(lead, (phone.PHONE_OPT_OUT_TEXT, phone.PHONE_CANDIDATE_END_TEXT))
            self.assertNotRegex(lead.lower(), r"record|consent|opt|appeal")


class TestClassifier(unittest.TestCase):
    def test_controls(self):
        self.assertEqual(phone.PHONE_REPEAT_PRESENCE_LEADS,
                         {"repeat": "Of course.", "presence": "Yes, I can hear you.",
                          "line": "Of course."}, "brief-approved leads only")
        for text, kind in CONTROLS:
            with self.subTest(text=text):
                self.assertEqual(phone.phone_repeat_presence_kind(text), kind)

    def test_negatives_are_not_controls(self):
        for text in NEGATIVES:
            with self.subTest(text=text):
                self.assertIsNone(phone.phone_repeat_presence_kind(text))
        self.assertIsNone(phone.phone_repeat_presence_kind(None))

    def test_punctuation_independent(self):
        for text in ("Hello", "Hello?", "hello!", "HELLO.", "Hello, hello..."):
            self.assertEqual(phone.phone_repeat_presence_kind(text), "presence")

    def test_classifier_ignores_environment(self):
        with patch.dict(os.environ, OFF):
            off = [phone.phone_repeat_presence_kind(t) for t, _ in CONTROLS]
        with patch.dict(os.environ, ON):
            on = [phone.phone_repeat_presence_kind(t) for t, _ in CONTROLS]
        self.assertEqual(off, on)

    def test_reply_is_lead_plus_same_question(self):
        q = "What is your notice period?"
        self.assertEqual(phone.phone_repeat_presence_reply("repeat", q), "Of course. " + q)
        self.assertEqual(phone.phone_repeat_presence_reply("presence", q),
                         "Yes, I can hear you. " + q)
        self.assertTrue(phone.phone_repeat_presence_reply("line", q).endswith(q))

    def test_arbiter_priority_and_immutability(self):
        base = dict(exchange_id=3, revision=1, question_key="k1")
        d = phone.phone_clarification_decision(
            **base, protected="withdrawal", continuation_owned=True,
            repeat_kind="repeat", repeat_budget_available=True)
        self.assertEqual((d.action, d.priority), ("defer_protected", "protected_stop"))
        d = phone.phone_clarification_decision(
            **base, protected="callback", continuation_owned=True, repeat_kind="repeat",
            repeat_budget_available=True)
        self.assertEqual(d.priority, "protected_callback_identity_conflict")
        d = phone.phone_clarification_decision(
            **base, continuation_owned=True, repeat_kind="repeat", repeat_budget_available=True)
        self.assertEqual(d.action, "defer_continuation")
        d = phone.phone_clarification_decision(**base, repeat_kind="presence",
                                               repeat_budget_available=True)
        self.assertEqual((d.action, d.predicate), ("repeat_hold", "presence"))
        d = phone.phone_clarification_decision(**base, repeat_kind="repeat")
        self.assertEqual(d.action, "repeat_exhausted")
        d = phone.phone_clarification_decision(**base)
        self.assertEqual((d.action, d.priority), ("advance", "ordinary_advance"))
        with self.assertRaises(FrozenInstanceError):
            d.action = "repeat_hold"
        self.assertEqual(phone.PHONE_CLARIFICATION_PRIORITY.index("explicit_repeat_presence"), 3)
        self.assertLess(phone.PHONE_CLARIFICATION_PRIORITY.index("continuation_ownership"),
                        phone.PHONE_CLARIFICATION_PRIORITY.index("narrow_essential_repair"))

    def test_repeat_control_is_never_interrupted_credit(self):
        q = "Tell me about your recent role."
        with patch.dict(os.environ, {**ON, "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}):
            self.assertFalse(phone.phone_interrupted_answer_supported(q, "Repeat the question again"))
            self.assertTrue(phone.phone_interrupted_answer_supported(q, ANSWER))
        with patch.dict(os.environ, OFF):
            # Baseline defect retained when OFF.
            self.assertTrue(phone.phone_interrupted_answer_supported(q, "Repeat the question again"))


class _S06Coordinator(_VirtualCoordinatorTest):
    @staticmethod
    def deliver(hooks, text):
        """The bot line `text` played in full."""
        hooks["speech_sequence"][0] += 1
        hooks["reply_started"].set()
        hooks["speech_first_audio"].set()
        hooks["reply_handle"][0] = _FakeSpeech()
        hooks["latest_assistant"][0] = text
        hooks["assistant_delivery_complete"].set()

    async def schedule(self, clock, turns, *, seed=None, conflict=False,
                       fragment=None, slow_first_commit=False):
        agent, session, state, client, hooks = await self.coordinator()
        if slow_first_commit:
            original = client.commit_boundary

            async def slow(*args, **kwargs):
                key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                if key == "k1":
                    await asyncio.sleep(1.5)
                return await original(*args, **kwargs)
            client.commit_boundary = slow
        try:
            for counter, values in (seed or {}).items():
                getattr(agent, counter).update(values)
            if conflict:
                agent._conflict_reply_pending["value"] = True
            hooks["assistant_delivery_complete"].set()
            trace = []
            for index, text in enumerate(turns):
                context = await self.turn(hooks, text)
                if fragment is not None and index == fragment[0]:
                    # A second final while the held reply is still pre-audio.
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].clear()
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_handle"][0] = _FakeSpeech()
                    context = await self.turn(hooks, fragment[1])
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "fallback": snapshot.get("fallback"),
                    "objective": agent._generation_objective,
                    "keys": list(client.committed_keys),
                    "answer_reasks": dict(agent._answer_reask_counts),
                })
                self.deliver(hooks, snapshot.get("fallback") or "")
            await asyncio.sleep(1.5 if slow_first_commit else .8)
            result = self.snapshot(agent, client, hooks)
            result.update(
                trace=trace,
                outcomes=[row["disposition"] for row in client.boundaries],
                decision=agent._clarification_decision[0],
                consumed=list(agent._clarification_consumed),
                questions=[q.spoken_text for q in state.questions],
                categories=[
                    call.kwargs.get("error_category")
                    for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                    if call.kwargs.get("error_type") == "phone_repeat_presence"
                ],
            )
            return result
        finally:
            await self.close(hooks)

    def run_case(self, turns, **kwargs):
        async def scenario(clock):
            return await self.schedule(clock, turns, **kwargs)
        baseline = self.run_virtual(scenario, OFF)
        for profile in (MASTER_OFF, CHILD_OFF):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, ON)


class TestRepeatPresenceCoordinator(_S06Coordinator):
    def assert_held_on_k1(self, on, lead, reasks=None):
        q1 = on["questions"][0]
        self.assertEqual(on["keys"], [], "a control must never commit the owed key")
        self.assertEqual(on["answer_reasks"], {"k1": 1} if reasks is None else reasks)
        step = on["trace"][0]
        self.assertEqual(step["objective"], q1)
        self.assertEqual(step["fallback"], lead + " " + q1)
        self.assertIn(lead + " " + q1, step["instructions"])
        self.assertNotIn(on["questions"][1], step["instructions"])
        self.assertEqual(on["decision"].action, "repeat_hold")
        self.assertEqual(on["decision"].question_key, "k1")

    def test_controls_hold_the_owed_key(self):
        for text, kind, routed in (
            ("Repeat the question again", "repeat", False),
            ("sorry I couldn't get you", "repeat", False),
            ("voice is breaking", "line", False),
            ("Hello", "presence", False),
            ("Hello hello", "presence", False),
            ("Hello?", "presence", False),
            ("Can you repeat the question?", "repeat", True),
            ("Are you there?", "presence", True),
        ):
            with self.subTest(text=text):
                off, on = self.run_case([text])
                # A routed request keeps its existing separate (uncounted)
                # limit, exactly as baseline: no answer budget is spent.
                self.assert_held_on_k1(
                    on, phone.PHONE_REPEAT_PRESENCE_LEADS[kind],
                    off["answer_reasks"] if routed else None)
                if routed:
                    self.assertEqual(on["answer_reasks"], {})
                self.assertIn(kind + "_hold", on["categories"])

    def test_routed_requests_do_not_spend_answer_budget(self):
        # Routed requests stay uncounted, so two unrouted controls after them
        # still both get the lead within the answer cap of two.
        _, on = self.run_case(["Could you repeat that?", "Are you still there?",
                               "Hello", "Repeat the question again"])
        self.assertEqual(on["keys"], [])
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertNotIn("repeat_exhausted", on["categories"])

    def test_off_retains_baseline_defects(self):
        # Unpunctuated presence/repeat phrases advance in the baseline.
        for text in ("Hello", "Repeat the question again", "voice is breaking"):
            with self.subTest(text=text):
                off, _ = self.run_case([text])
                self.assertEqual(off["keys"], ["k1"])

    def test_negatives_match_baseline(self):
        for text in (
            "Hello, I handled ninety calls a day.",
            "When a customer says can you repeat that, I explain the plan again.",
            LONG_REPEAT,
            "One minute call handling was my main metric.",
            "Can I repeat again?",
            ANSWER,
        ):
            with self.subTest(text=text):
                off, on = self.run_case([text])
                for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
                    self.assertEqual(on[key], off[key], key)
                self.assertEqual(on["trace"][0]["instructions"], off["trace"][0]["instructions"])
                self.assertEqual(on["categories"], [])

    def test_positive_hello_answer_commits_raw_words(self):
        off, on = self.run_case(["Hello, I handled ninety calls a day."])
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn("ninety calls", on["boundaries"][0][3][-1][1])

    def test_owner_scenario_repeat_hello_then_partial_answer(self):
        off, on = self.run_case(["Can you repeat the question", "Hello", ANSWER])
        q1, q2 = on["questions"]
        self.assertEqual([s["keys"] for s in on["trace"]], [[], [], ["k1"]])
        self.assertEqual(on["keys"], ["k1"], "the same key advances exactly once")
        self.assertEqual(on["outcomes"], ["asked_answered"])
        self.assertEqual(on["trace"][1]["fallback"], "Yes, I can hear you. " + q1)
        self.assertEqual(on["trace"][2]["objective"], q2)
        # The routed request is uncounted (baseline); "Hello" spends one.
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertIn(ANSWER, on["boundaries"][0][3][-1][1])
        # Baseline defect: "Hello" is committed as k1's answer and the real
        # answer is credited to k2.
        self.assertEqual(off["keys"], ["k1", "k2"])

    def test_budget_exhaustion_falls_back_to_baseline(self):
        seed = {"_answer_reask_counts": {"k1": 2}}
        off, on = self.run_case(["Hello"], seed=seed)
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertIn("repeat_exhausted", on["categories"])
        # The exhausted decision is the one the commit consumed (same object).
        self.assertEqual(on["decision"].action, "repeat_exhausted")
        self.assertEqual(on["consumed"], [on["decision"]])
        self.assertEqual(on["consumed"][0].predicate, "presence")
        # Bounded advance is recorded as unanswered, never as an answer.
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        off, on = self.run_case(["Repeat the question again"], seed=seed)
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        # A routed request keeps the baseline (uncounted) re-ask at the cap.
        off, on = self.run_case(["Can you please repeat it"], seed=seed)
        self.assertEqual((on["keys"], on["answer_reasks"]), (off["keys"], off["answer_reasks"]))
        self.assertEqual(on["keys"], [])

    def test_combined_cap_is_respected(self):
        seed = {"_answer_reask_counts": {"k1": 1}, "_ask_drift_reask_counts": {"k1": 2}}
        _, on = self.run_case(["Repeat the question again"], seed=seed)
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertIn("repeat_exhausted", on["categories"])

    def test_three_controls_never_exceed_answer_cap(self):
        _, on = self.run_case(["Hello", "Hello", "Repeat the question again"])
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertEqual(on["categories"][:2], ["presence_hold", "presence_hold"])
        self.assertIn("repeat_exhausted", on["categories"])

    def test_protected_conflict_keeps_baseline(self):
        off, on = self.run_case(["Hello"], conflict=True)
        for key in ("keys", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key])
        self.assertNotIn("presence_hold", on["categories"])

    def test_yes_and_thirty_days_controls(self):
        async def build(clock, text):
            agent, session, state, client, hooks = await self.coordinator()
            state.questions[0] = phone.PhonePlanQuestion(
                "k1", "Are you comfortable working from the office?", True, None)
            state.questions[1] = phone.PhonePlanQuestion(
                "k2", "What is your notice period?", True, None)
            try:
                hooks["latest_assistant"][0] = state.question_at(0).spoken_text
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Yes")
                await asyncio.sleep(.05)
                self.deliver(hooks, "Great. " + state.question_at(1).spoken_text)
                await self.turn(hooks, text)
                await asyncio.sleep(.8)
                return list(client.committed_keys), dict(agent._answer_reask_counts)
            finally:
                await self.close(hooks)
        for text, expected in (("Thirty days.", ["k1", "k2"]), ("Hello", ["k1"])):
            with self.subTest(text=text):
                on = self.run_virtual(lambda clock: build(clock, text), ON)
                self.assertEqual(on[0], expected)
                if text == "Hello":
                    self.assertEqual(on[1], {"k2": 1}, "the repeat targets the owed key")

    def test_affirmative_greeting_answers_yes_no_like_baseline(self):
        # Review finding 1: "Hello, yes" to a yes/no question is a real answer,
        # with the re-ask budget fresh or already spent.
        async def scenario(clock, text, seed):
            agent, session, state, client, hooks = await self.coordinator()
            state.questions[0] = phone.PhonePlanQuestion(
                "k1", "Are you comfortable working from the office?", True, None)
            agent._answer_reask_counts.update(seed)
            try:
                hooks["latest_assistant"][0] = state.question_at(0).spoken_text
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, text)
                await asyncio.sleep(.8)
                result = self.snapshot(agent, client, hooks)
                result.update(
                    outcomes=[row["disposition"] for row in client.boundaries],
                    answer_reasks=dict(agent._answer_reask_counts),
                )
                return result
            finally:
                await self.close(hooks)
        for text in AFFIRMATIVE_GREETINGS[:5] + ("Yes",):
            for seed in ({}, {"k1": 2}):
                with self.subTest(text=text, seed=seed):
                    off = self.run_virtual(lambda clock: scenario(clock, text, seed), OFF)
                    on = self.run_virtual(lambda clock: scenario(clock, text, seed), ON)
                    self.assertEqual(on["keys"], ["k1"])
                    for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
                        self.assertEqual(on[key], off[key], key)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
