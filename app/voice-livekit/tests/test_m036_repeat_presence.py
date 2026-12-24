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
import sys
import types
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
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "off"}
MASTER_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "on"}
CHILD_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "off"}
#: Final review finding 1: every child ON (provider-switch children stay off,
#: as in the other all-children runs), so a hold race shows in the bundle.
FULL_BUNDLE = {
    **{name: "on" for name in phone_m036_bundle.CHILD_NAMES},
    "PHONE_M036_BUNDLE": "on", "PHONE_SAARAS_V4": "off",
    "PHONE_BULBUL_V4": "off", "PHONE_STT_FINAL_METRICS": "off",
    "PHONE_FOLLOWUP_WORDING": "fixed",
    "PHONE_CANDIDATE_QNA_HOLD": "off",  # M061 S28: the hold has its own tests; this suite pins today's behaviour
}
ANSWER ="I have worked in operations for six years."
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
#: Fix-C: repeat requests as STT returned them on the 115 real calls (generic
#: phrasing only) that the first S06 matcher missed, plus Indian-English
#: variants of the same shapes. Each one was answered by a re-ask on the call.
REAL_CALL_CONTROLS = (
    ("Sorry, can you please come again?", "repeat"),
    ("Can you please come again?", "repeat"),
    ("Sorry, can you come again?", "repeat"),
    ("I'm sorry, can you come again?", "repeat"),
    ("Can you come again with the question?", "repeat"),
    ("Can you come back to the question?", "repeat"),
    ("Hello Sorry, could you please pardon again?", "repeat"),
    ("I'm sorry, could you pardon?", "repeat"),
    ("I'm so sorry, could you please repeat that again?", "repeat"),
    ("Sorry if you don't mind, could you please repeat the question?", "repeat"),
    ("Yeah. Sorry, can you please come again?", "repeat"),
    ("Sorry I am not getting you", "repeat"),
    ("Sorry ma'am, I didn't get your question", "repeat"),
    ("Can you say that again?", "repeat"),
    ("Please pardon", "repeat"),
    # A filler-only turn asked as a question is a pardon. The patience gate
    # would otherwise suppress "Sorry?" as a hesitation and leave silence.
    ("Sorry?", "repeat"),
    ("Excuse me?", "repeat"),
    ("Sorry ma'am?", "repeat"),
)
#: Fix-C: real-call turns near these shapes that are NOT repeat requests.
REAL_CALL_NEGATIVES = (
    "Sorry.",
    "I am so sorry",
    "Sorry Okay Hmm",
    "Sorry Not not",
    "Yes Sorry, year and half year.",
    "Sorry, in Indiranagar.",
    "Sorry, come on.",
    "Okay, one more question.",
    "Okay, what about your courses?",
    "So what will be my role?",
    "Hello Actually I am not understanding what the call is all about",
    "I am not getting the salary I wanted.",
    "Can I repeat?",
    "Can you call me back?",
    "Yes, sorry?",
    "I'm audible.",
    "Can you come again tomorrow?",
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
    # Fix-C: "Sorry?" moved to REAL_CALL_CONTROLS. Classifying it None left
    # the patience gate to suppress it as a hesitation (silence after a
    # direct pardon); the unpunctuated "Sorry" stays a negative.
    "Sorry",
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

    def test_real_call_repeat_requests(self):
        # Fix-C (defect 5): "come again" / "pardon" shapes with a modal lead.
        for text, kind in REAL_CALL_CONTROLS:
            with self.subTest(text=text):
                self.assertEqual(phone.phone_repeat_presence_kind(text), kind)

    def test_real_call_near_misses_are_not_controls(self):
        # Fix-C: a real answer or question that merely contains "sorry",
        # "again" or "come" keeps baseline routing.
        for text in REAL_CALL_NEGATIVES:
            with self.subTest(text=text):
                self.assertIsNone(phone.phone_repeat_presence_kind(text))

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


class TestLateRepeatAfterBareAck(_S06Coordinator):
    """Fix-C (defect 5, sim ebe5f4b9): "Yeah", then "Sorry, can you please
    come again?" begun before the next line's first audio.

    The bare "Yeah" committed while the request was still being spoken, the
    cursor moved on, and the bot re-asked the NEXT question (both arms). ON,
    the held acknowledgement's commit waits for that next final; the request
    repeats the question the candidate heard, and the real answer commits it.
    """

    ADVANCE = "Thanks. " + "What is your notice period?"

    async def late(self, clock, first, second, *, speaking_again=True,
                   predates=True, cut=True, answer=ANSWER):
        speaking = {"value": False}
        agent, session, state, client, hooks = await self.coordinator(
            candidate_speaking=speaking)
        try:
            hooks["assistant_delivery_complete"].set()  # Q1 played in full
            await self.turn(hooks, first)
            # The advance reply is created; the candidate speaks again
            # before its first audio (or, as a control, stays quiet).
            hooks["speech_sequence"][0] += 1
            hooks["reply_started"].set()
            hooks["assistant_delivery_complete"].clear()
            started_wall = agent_mod.time.time()
            speaking["value"] = speaking_again
            await asyncio.sleep(.7)
            keys_mid_speech = list(client.committed_keys)
            hooks["speech_first_audio"].set()
            hooks["latest_assistant_anchor"][0] = int(agent_mod.time.time() * 1000)
            hooks["latest_assistant"][0] = self.ADVANCE
            await asyncio.sleep(.9)
            hooks["reply_handle"][0] = _FakeSpeech(interrupted=cut)
            if not cut:
                hooks["assistant_delivery_complete"].set()
            await asyncio.sleep(.5)
            speaking["value"] = False
            speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(.5)
            anchor = started_wall if predates else agent_mod.time.time()
            context = types.SimpleNamespace(items=[])
            try:
                await hooks["on_native_turn"](
                    second,
                    types.SimpleNamespace(text_content=second,
                                          metrics={"started_speaking_at": anchor}),
                    context,
                )
            except sys.modules["livekit.agents"].StopResponse:
                pass
            await asyncio.sleep(.3)
            snapshot = agent._endpointing_reply_snapshot
            after_request = {
                "fallback": snapshot.get("fallback"),
                "objective": agent._generation_objective,
                "keys": list(client.committed_keys),
                "instructions": "\n".join(str(i.get("content")) for i in context.items),
            }
            self.deliver(hooks, snapshot.get("fallback") or "")
            await self.turn(hooks, answer)
            await asyncio.sleep(1.0)
            result = self.snapshot(agent, client, hooks)
            result.update(
                keys_mid_speech=keys_mid_speech, after_request=after_request,
                answer_reasks=dict(agent._answer_reask_counts),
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

    def run_late(self, first, second, **kwargs):
        async def scenario(clock):
            return await self.late(clock, first, second, **kwargs)
        baseline = self.run_virtual(scenario, OFF)
        for profile in (MASTER_OFF, CHILD_OFF):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, ON)

    def test_request_repeats_the_heard_question(self):
        off, on = self.run_late("Yeah", "Sorry, can you please come again?")
        q1, q2 = on["questions"]
        # Baseline defect retained OFF: "Yeah" is k1's answer, Q2 is re-asked.
        self.assertEqual(off["keys_mid_speech"], ["k1"])
        self.assertTrue(off["after_request"]["fallback"].endswith(q2))
        self.assertEqual(off["keys"], ["k1", "k2"], "baseline: the real answer lands on k2")
        # ON: "Yeah" is never committed while the request is being spoken.
        self.assertEqual(on["keys_mid_speech"], [])
        self.assertEqual(on["after_request"]["keys"], [])
        self.assertEqual(on["after_request"]["objective"], q1)
        self.assertEqual(on["after_request"]["fallback"], "Of course. " + q1)
        self.assertIn("Of course. " + q1, on["after_request"]["instructions"])
        self.assertNotIn(q2, on["after_request"]["instructions"])
        self.assertIn("late_repeat_hold", on["categories"])
        self.assertIn("repeat_hold_commit_skipped", on["categories"])
        # The real answer then commits k1, once, with its own words.
        self.assertEqual(on["keys"], ["k1"])
        k1 = [row for row in on["boundaries"] if row[0] == "k1"]
        self.assertEqual(len(k1), 1)
        self.assertIn(ANSWER, " ".join(text for _, text in k1[0][3]))
        self.assertEqual(on["objective"], q2)
        # A routed request keeps its existing uncounted limit.
        self.assertEqual(on["answer_reasks"], {})

    def test_line_cut_before_its_question_also_repeats(self):
        # The request began after the line started, but the cut line only
        # played its acknowledgement: the candidate never heard Q2.
        off, on = self.run_late("Yeah", "Sorry I am not getting you", predates=False)
        q1 = on["questions"][0]
        self.assertEqual(on["after_request"]["fallback"], "Of course. " + q1)
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["answer_reasks"], {"k1": 1})  # unrouted: one answer re-ask

    def test_continuation_releases_the_commit(self):
        # Not a repeat: the held "Yes" commits as soon as the next final lands
        # (its words join the same answer), and nothing is repeated.
        off, on = self.run_late("Yes", "and I am fine with the office as well")
        self.assertEqual(on["keys_mid_speech"], [])
        self.assertIn("k1", on["after_request"]["keys"])
        self.assertNotIn("late_repeat_hold", on["categories"])
        self.assertNotEqual(on["after_request"]["fallback"], "Of course. " + on["questions"][0])

    def test_no_hold_when_candidate_is_quiet_or_answer_is_substantive(self):
        for first, speaking in (("Yeah", False), (ANSWER, True)):
            with self.subTest(first=first, speaking=speaking):
                off, on = self.run_late(first, "Sorry, can you please come again?",
                                        speaking_again=speaking)
                self.assertEqual(on["keys_mid_speech"], ["k1"])
                self.assertNotIn("late_repeat_commit_wait", on["categories"])
                self.assertNotIn("late_repeat_hold", on["categories"])

    def test_question_heard_in_full_is_not_reclaimed(self):
        # The next line played its question in full and was not cut: a later
        # request is about THAT question (baseline routing).
        off, on = self.run_late("Yeah", "Sorry, can you please come again?",
                                predates=False, cut=False)
        self.assertNotIn("late_repeat_hold", on["categories"])
        # S06's ordinary repeat re-asks the heard Q2 ("Of course. ..."), so
        # the bot lines differ by design; every candidate word is filed under
        # the same key as the baseline.
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(self.candidate_words(on), self.candidate_words(off))

    @staticmethod
    def candidate_words(result):
        return [(row[0], [text for who, text in row[3] if who == "candidate"])
                for row in result["boundaries"]]

    # Final review finding 1: a held acknowledgement must never move a later,
    # NON-repeat final onto the wrong key. Every such second final files its
    # words exactly as the baseline does (S06 alone and the full bundle).

    @staticmethod
    def filed(result):
        return {
            "boundaries": result["boundaries"],
            "keys": result["keys"],
            "after_keys": result["after_request"]["keys"],
            "after_objective": result["after_request"]["objective"],
            "answer_reasks": result["answer_reasks"],
        }

    def test_non_repeat_second_finals_file_like_the_baseline(self):
        cases = (
            ("q2 heard in full, then its answer", "Yes",
             "My notice period is thirty days.", {"predates": False, "cut": False}),
            ("barge-in answer cuts q2", "Yes",
             "My notice period is thirty days.", {"predates": False, "cut": True}),
            ("continuation begun before q2", "Yeah",
             "and I am fine with the office as well", {}),
            ("presence check begun before q2", "Yeah", "Hello?", {}),
            ("backchannel during q2", "Yes", "Hmm okay", {"predates": False}),
        )
        for name, first, second, kwargs in cases:
            with self.subTest(case=name):
                off, on = self.run_late(first, second, answer="That is all.", **kwargs)
                self.assertEqual(self.filed(on), self.filed(off))
                self.assertNotIn("late_repeat_hold", on["categories"])

    async def backchannel_then_barge_in(self, clock, first, second):
        """q1 answered "Yes"; a short noise overlaps q2's first audio (the
        hold starts); the candidate hears q2 and barges in with its answer."""
        speaking = {"value": False}
        agent, session, state, client, hooks = await self.coordinator(
            candidate_speaking=speaking)
        try:
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, first)
            hooks["speech_sequence"][0] += 1
            hooks["reply_started"].set()
            hooks["assistant_delivery_complete"].clear()
            await asyncio.sleep(.5)
            speaking["value"] = True
            await asyncio.sleep(.2)
            hooks["speech_first_audio"].set()
            hooks["latest_assistant_anchor"][0] = int(agent_mod.time.time() * 1000)
            hooks["latest_assistant"][0] = self.ADVANCE
            await asyncio.sleep(.3)
            speaking["value"] = False
            speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(1.2)
            speaking["value"] = True
            started = agent_mod.time.time()
            hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
            await asyncio.sleep(1.5)
            speaking["value"] = False
            speaking["ended_mono"] = agent_mod._monotonic()
            await asyncio.sleep(.6)
            context = types.SimpleNamespace(items=[])
            try:
                await hooks["on_native_turn"](second, types.SimpleNamespace(
                    text_content=second, metrics={"started_speaking_at": started}), context)
            except sys.modules["livekit.agents"].StopResponse:
                pass
            await asyncio.sleep(1.5)
            return self.snapshot(agent, client, hooks)
        finally:
            await self.close(hooks)

    def test_barge_in_answer_after_held_yes_lands_on_the_next_key(self):
        async def scenario(clock):
            return await self.backchannel_then_barge_in(
                clock, "Yes", "My notice period is thirty days.")
        off = self.run_virtual(scenario, OFF)
        self.assertEqual(off["keys"], ["k1", "k2"])
        on = self.run_virtual(scenario, ON)
        self.assertEqual(on["boundaries"], off["boundaries"])
        self.assertEqual(on["keys"], off["keys"])
        # Full bundle: q1 keeps only "Yes"; the notice answer is q2's.
        bundle = self.run_virtual(scenario, FULL_BUNDLE)
        self.assertEqual(bundle["keys"], ["k1", "k2"])
        rows = {row[0]: [text for who, text in row[3] if who == "candidate"]
                for row in bundle["boundaries"]}
        self.assertEqual(rows["k1"], ["Yes"])
        self.assertIn("My notice period is thirty days.", " ".join(rows["k2"]))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
