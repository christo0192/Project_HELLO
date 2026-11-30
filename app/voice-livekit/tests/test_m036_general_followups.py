"""S13 bounded general missing-slot follow-ups. Synthetic, no providers.

Drives the real native coordinator on the S12 virtual clock with in-memory
fakes and synthetic candidate lines (no real transcript text). OFF traces keep
the baseline behaviour (a half answer to a compound question is committed and
the call moves on); ON assertions are separate. Every coordinator schedule
also proves master-OFF/children-ON, prerequisite-OFF and child-OFF equal
baseline for everything candidate-facing and durable.
"""
from __future__ import annotations

import asyncio
import functools
import json
import os
from pathlib import Path
import re
import types
import unittest
from unittest.mock import patch

from tests import test_m036_essential_repair as s07
from tests import test_phone_overlap_merge as overlap_tests
from tests.test_phone_gate import _FakeSpeech, _default_state, _make_native_coordinator
import agent as agent_mod
import phone_m036_bundle
import phone
import phone_question_slots as slots

FLAG = "PHONE_GENERAL_FOLLOWUPS"
S06 = "PHONE_REPEAT_PRESENCE_REPAIR"
S07 = "PHONE_ESSENTIAL_ANSWER_REPAIR"
MASTER = "PHONE_M036_BUNDLE"
#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment
#: (an all-children-ON run then still compares like with like).
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
ON = {**_M036_BASE, MASTER: "on", S06: "on", S07: "on", FLAG: "on"}
OFF = {**_M036_BASE, MASTER: "off", S06: "off", S07: "off", FLAG: "off"}
MASTER_OFF = {**_M036_BASE, MASTER: "off", S06: "on", S07: "on", FLAG: "on"}
PREREQ_OFF = {**_M036_BASE, MASTER: "on", S06: "off", S07: "off", FLAG: "on"}
CHILD_OFF = {**_M036_BASE, MASTER: "on", S06: "on", S07: "on", FLAG: "off"}

Q = {
    "q1": "To start, could you tell me a little about yourself and walk me through your most recent role?",
    "q2": "In your previous roles, how did your actual results compare to the targets you were expected to reach?",
    "q3": "In your most recent role, how much talk time did you average and how many calls did you handle per day?",
    "q4": ("Have you worked day shifts before, and would you be comfortable working them from the "
           "Koramangala Bangalore office?"),
    "q5": ("Looking back at your company history, how long did you stay in each, and what led you to "
           "move from one to the next?"),
    "q6": "What is your current yearly CTC, not including any variable pay?",
    "q7": ("What is your expected annual CTC for this role, and how open are you to negotiating that "
           "number if an offer comes through?"),
    "q8": ("What is your notice period, and if things move ahead, would you be able to start by "
           "November 10th?"),
    "q9": ("Are you currently living in Bangalore, and if so, which part of the city, or if not, are "
           "you willing to relocate?"),
    "q10": ("In your previous role, which courses or products did you handle, and do you have "
            "experience selling tech courses?"),
}
#: A candidate-specific question (no signature): never probed.
CUSTOM_Q = "At Acme Learning, how did you move a hesitant parent from first call to enrolment?"
NEXT_Q = "Tell me about your recent role."


def line(slot_key, question):
    resolved = slots.resolve_question_spec(question)
    return slots.followup_ask(resolved, slot_key)[0]


#: (question, half answer, expected missing slot, the missing part) — synthetic.
CHALLENGE = (
    ("q3", "I used to handle around 120 calls daily.", "q3.talk_time", "About three hours."),
    ("q3", "Roughly 150 dials every day.", "q3.talk_time", "Close to two and a half hours."),
    ("q3", "Around 3 hours of talk time.", "q3.call_count", "Around eighty calls."),
    ("q3", "My talk time was about four hours.", "q3.call_count", "Near 100 calls."),
    ("q7", "My expected CTC is 6 lakhs.", "q7.stance", "It is slightly negotiable."),
    ("q7", "I am expecting 8 LPA.", "q7.stance", "I am flexible on that."),
    ("q7", "Around 30 percent hike on current.", "q7.stance", "It's open for discussion."),
    ("q7", "Negotiable.", "q7.amount", "Around nine lakhs."),
    ("q7", "I am open to negotiation.", "q7.amount", "About 7 LPA."),
    ("q8", "Yes, I can start by then.", "q8.notice", "Thirty days."),
    ("q8", "Yes", "q8.notice", "Fifteen days."),
    ("q9", "Yes", "q9.area", "Near HSR Layout."),
    ("q9", "Yes, I live in Bangalore.", "q9.area", "Whitefield side."),
    ("q9", "No, I'm in Chennai.", "q9.relocation", "Yes, I can relocate."),
    ("q9", "I'm not in Bangalore, I stay in Mysuru.", "q9.relocation", "Yes, I am ready to shift."),
    ("q10", "I handled UPSC courses.", "q10.tech", "No, I haven't sold tech courses."),
    ("q10", "I sold MBA programs for working professionals.", "q10.tech", "Yes, some data science."),
    ("q10", "Yes", "q10.products", "Mostly data science courses."),
    ("q4", "Yes, I have worked day shifts before.", "q4.office_ok", "Yes, I'm comfortable with that."),
    ("q4", "I can come to the Koramangala office, that's fine.", "q4.prior_day_shift",
     "Yes, in my last job."),
    ("q5", "I stayed 2 years at one company and 1 year at another.", "q5.reasons",
     "I moved for better growth."),
    ("q5", "I left for better growth and salary.", "q5.durations", "Two years and then one year."),
    ("q2", "My target was 10 admissions per month.", "q2.actual_result", "I usually exceeded it."),
)

#: CHALLENGE cases whose missing part is recovered as evidence but whose
#: durable disposition stays baseline's (inherited recording rules).
UNIMPROVED_DISPOSITIONS: list = [("q9", "Yes")]

#: Complete, declined, ambiguous or unsupported answers: ZERO follow-ups.
CONTROLS = (
    ("q1", "I am a counsellor at an edtech firm handling admissions for two years."),
    ("q2", "I usually exceeded my targets by 20 percent."),
    ("q3", "120 calls and 3 hours talk time."),
    ("q3", "Around 150 and 3."),
    ("q3", "Talk time and calls I don't remember exactly."),
    ("q4", "Yes"),
    ("q4", "No"),
    ("q4", "Yes, I'm comfortable with that."),
    ("q4", "Yes, I have done day shifts and the office is fine."),
    ("q5", "I left for personal reasons after 2 years."),
    ("q5", "I have only worked at one company, for three years."),
    ("q6", "6 lakhs"),
    ("q6", "I'd rather not say."),
    ("q7", "Expected is 8 lakhs and it is negotiable."),
    ("q7", "I'd rather not say, but I'm open."),
    ("q7", "Expected is 8 lakhs but I'd rather not discuss negotiation."),
    ("q7", "Fifteen."),
    ("q7", "Depends on the role."),
    ("q8", "30 days."),
    ("q8", "Immediately."),
    ("q9", "Yes, I live in Koramangala."),
    ("q9", "No, I'm in Chennai but I can relocate."),
    ("q10", "I sold data science courses."),
    ("q10", "Yes, UPSC courses."),
    ("q3", "120 calls a day, what is the salary for this role?"),
    ("q7", "8 lakhs. Is that okay?"),
    # Review round: an answered result phrased with a plain verb or a second
    # figure, and an area the list does not know (misspelt / comma form).
    ("q2", "Target was 15 and I made 18."),
    ("q2", "My target was 10 admissions per month and I did 12."),
    ("q2", "My target was 20 sales a month, I used to do 25."),
    ("q2", "Target was 10 lakh revenue, I touched 12 lakh."),
    ("q2", "My target was 15, I got to 18."),
    ("q9", "I live in Bangalore, Kormangala."),
    ("q9", "I live in Bangalore, Halasuru."),
    ("q9", "Yes I'm in Bangalore, Hoskote."),
)


class TestGeneralFollowupLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_general_followup"}


class TestFlagsAndWiring(unittest.TestCase):
    def test_literal_flags_require_master_child_and_prerequisite(self):
        values = (None, "", "off", "false", "1", "invalid", "ON", " on ")
        on = {"ON", " on ", " On "}
        for master in values:
            for child in values:
                for prereq in (None, "off", " On "):
                    with self.subTest(master=master, child=child, prereq=prereq), \
                            patch.dict(os.environ, {}, clear=True):
                        for name, value in ((MASTER, master), (FLAG, child), (S06, prereq)):
                            if value is not None:
                                os.environ[name] = value
                        self.assertEqual(
                            phone.phone_general_followups_enabled(),
                            master in on and child in on and prereq in on,
                        )

    def test_literal_reads_are_scanner_visible(self):
        source = Path(phone.__file__).read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_GENERAL_FOLLOWUPS")', source)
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
        api_example = root / "app/api/.env.example"
        if api_example.exists():
            self.assertNotIn(FLAG, api_example.read_text(encoding="utf-8"))

    def test_new_runtime_module_is_packaged_and_compiled(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        copy = [line for line in (worker / "Dockerfile").read_text(encoding="utf-8").splitlines()
                if line.startswith("COPY agent.py ")]
        self.assertEqual(len(copy), 1)
        self.assertIn(" phone_question_slots.py ", copy[0])
        quality = (root / ".github/workflows/quality.yml").read_text(encoding="utf-8")
        self.assertIn("app/voice-livekit/phone_question_slots.py", quality)
        # Pure runtime module: stdlib only, no environment, no logging.
        source = (worker / "phone_question_slots.py").read_text(encoding="utf-8")
        imports = set(re.findall(r"^(?:from|import) ([a-zA-Z_][\w.]*)", source, re.M))
        self.assertLessEqual(imports, {"__future__", "dataclasses", "re", "typing"})
        self.assertNotIn("os.getenv", source)
        self.assertNotIn("os.environ", source)

    def test_browser_and_r1_isolation(self):
        worker = Path(__file__).resolve().parents[1]
        for name in ("prompting.py", "r1_session.py", "main.py"):
            path = worker / name
            if path.exists():
                text = path.read_text(encoding="utf-8")
                self.assertNotIn(FLAG, text, name)
                self.assertNotIn("phone_question_slots", text, name)
                self.assertNotIn("general_followup", text, name)

    def test_copy_is_not_legal_wording_and_has_no_numbers(self):
        texts = [slots.FOLLOWUP_LEAD, agent_mod.PHONE_GENERAL_FOLLOWUP_INSTRUCTION,
                 agent_mod.PHONE_GENERAL_FOLLOWUP_CONTROL, *slots.FOLLOWUP_WORDING.values()]
        for text in texts:
            self.assertNotRegex(text.lower(), r"record|consent|opt[- ]?out|appeal|jurisdiction")
            self.assertNotRegex(text, r"\d")
            self.assertNotRegex(text.lower(), r"\b(?:great|perfect|excellent|good fit|solid|noted)\b")
        for value in (phone.PHONE_OPT_OUT_TEXT, phone.PHONE_CANDIDATE_END_TEXT):
            for ask in slots.FOLLOWUP_WORDING.values():
                self.assertNotIn(ask, value)

    def test_shared_bounds_have_one_source(self):
        self.assertEqual((phone.PHONE_SPONTANEOUS_PROBES_PER_KEY,
                          phone.PHONE_SPONTANEOUS_PROBES_PER_CALL,
                          phone.PHONE_ESSENTIAL_REPAIRS_PER_CALL), (1, 3, 2))
        self.assertEqual((phone.PHONE_SPONTANEOUS_PROBE_MAX_CONNECTED_SEC,
                          phone.PHONE_SPONTANEOUS_PROBE_EPISODE_MAX_SEC,
                          phone.PHONE_SPONTANEOUS_PROBE_MIN_REMAINING_SEC), (420.0, 45.0, 30.0))
        source = Path(agent_mod.__file__).read_text(encoding="utf-8")
        self.assertNotRegex(source, r"general[^\n]*(?:420|45\.0|30\.0)")


class TestArbiter(unittest.TestCase):
    def decide(self, **kwargs):
        return phone.phone_clarification_decision(exchange_id=3, revision=1, question_key="k1", **kwargs)

    def test_missing_slot_is_rank_five_below_every_protected_and_s07_input(self):
        hold = self.decide(missing_slot="q3.talk_time", general_budget_available=True)
        self.assertEqual((hold.action, hold.priority, hold.missing_slot),
                         ("general_hold", "missing_slot_followup", "q3.talk_time"))
        spent = self.decide(missing_slot="q3.talk_time")
        self.assertEqual(spent.action, "general_exhausted")
        for kwargs, action in (
            ({"protected": "withdrawal"}, "defer_protected"),
            ({"protected": "callback"}, "defer_protected"),
            ({"continuation_owned": True}, "defer_continuation"),
            ({"repeat_kind": "repeat", "repeat_budget_available": True}, "repeat_hold"),
            ({"essential_kind": "notice", "essential_budget_available": True}, "essential_hold"),
        ):
            with self.subTest(kwargs=kwargs):
                decision = self.decide(missing_slot="q3.talk_time",
                                       general_budget_available=True, **kwargs)
                self.assertEqual(decision.action, action)
                self.assertIsNone(decision.missing_slot)
        self.assertEqual(self.decide().action, "advance")
        self.assertEqual(self.decide(missing_slot="").action, "advance")

    def test_shared_ledger_one_per_key_three_per_call(self):
        ledger = phone.PhoneSpontaneousProbeLedger()
        self.assertTrue(ledger.reserve("essential:1:k1", "k1", essential=True))
        self.assertEqual(ledger.check("general:2:k1", "k1", essential=False), "key_spent")
        self.assertTrue(ledger.reserve("general:3:k2", "k2", essential=False))
        self.assertTrue(ledger.reserve("general:4:k3", "k3", essential=False))
        self.assertEqual(ledger.check("general:5:k4", "k4", essential=False), "call_spent")
        self.assertFalse(ledger.reserve("general:3:k2", "k2", essential=False), "idempotent")
        self.assertEqual((ledger.total, ledger.essential_total), (3, 1))


class _S13Coordinator(s07._S07Coordinator):
    QUESTIONS = (("k1", Q["q3"]), ("k2", NEXT_Q))
    STATE_EXTRA: dict = {}

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None}
            for key, text in self.QUESTIONS
        ], **self.STATE_EXTRA)
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                  **self.COORDINATOR_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(state.cursor).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def _run_profiles(self, scenario, *, s06_controls=False):
        baseline = self.run_virtual(scenario, OFF)
        profiles = (MASTER_OFF, PREREQ_OFF) + (() if s06_controls else (CHILD_OFF,))
        for profile in profiles:
            other = self.run_virtual(scenario, profile)
            self.assertEqual(self._comparable(other), self._comparable(baseline), profile)
        return baseline, self.run_virtual(scenario, ON)

    @staticmethod
    def _comparable(result):
        return {k: v for k, v in result.items() if k not in {"decision", "consumed"}}

    async def run_turns(self, clock, turns, *, seed=None, conflict=False, prompt=None,
                        fragment=None, ledger_seed=(), setup=None, interrupt_probe=False,
                        end=None):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            for counter, values in (seed or {}).items():
                getattr(agent, counter).update(values)
            for action_id, key in ledger_seed:
                agent._spontaneous_probe_ledger.reserve(action_id, key, essential=False)
            if conflict:
                agent._conflict_reply_pending["value"] = True
            if prompt is not None:
                hooks["latest_assistant"][0] = prompt
            if setup is not None:
                setup(agent, hooks)
            hooks["assistant_delivery_complete"].set()
            trace = []
            for index, text in enumerate(turns):
                context = await self.turn(hooks, text)
                if fragment is not None and index == fragment[0]:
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
                if interrupt_probe and index == 0:
                    # The follow-up line is cut before the candidate heard it.
                    hooks["speech_sequence"][0] += 1
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].set()
                    hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
                    hooks["latest_assistant"][0] = snapshot.get("fallback") or ""
                    hooks["assistant_delivery_complete"].clear()
                    agent._prior_turn_interrupted_snapshot()["value"] = True
                else:
                    self.deliver(hooks, snapshot.get("fallback") or "")
            await asyncio.sleep(.8)
            held_before_end = agent._general_followup["key"]
            if end == "hangup":
                hooks["close_event"].set()
            if end is not None:
                # hang-up / silence halt / session deadline: the leg ends by
                # itself (virtual time); its teardown runs in full.
                await asyncio.wait_for(asyncio.shield(hooks["task"]), timeout=3600)
            result = self.snapshot(agent, client, hooks)
            ledger = agent._spontaneous_probe_ledger
            result.update(
                held_before_end=held_before_end,
                drift_reasks=dict(agent._ask_drift_reask_counts),
                trace=trace,
                outcomes=[row["disposition"] for row in client.boundaries],
                questions=[q.spoken_text for q in state.questions],
                s13=_categories(hooks),
                s07=s07._categories(hooks),
                ledger=(ledger.total, ledger.essential_total),
                held=agent._general_followup["key"],
                decision=agent._clarification_decision[0],
                consumed=list(agent._clarification_consumed),
            )
            return result
        finally:
            await self.close(hooks)

    def words(self, result, key):
        rows = [row for row in result["boundaries"] if row[0] == key]
        self.assertEqual(len(rows), 1, "exactly one boundary (one CAS) for " + key)
        return " ".join(text for speaker, text in rows[0][3] if speaker != "assistant")


def _categories(hooks):
    return [
        call.kwargs.get("error_category")
        for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
        if call.kwargs.get("error_type") == "phone_general_followup"
    ]


class TestGeneralFollowupCoordinator(_S13Coordinator):
    def test_owner_script_calls_without_talk_time(self):
        first, answer = "I used to handle around 120 calls daily.", "About three hours."
        off, on = self.case([first, answer])
        probe = line("q3.talk_time", Q["q3"])
        held = on["trace"][0]
        self.assertEqual(held["keys"], [], "nothing commits while the follow-up is asked")
        self.assertEqual(held["fallback"], probe)
        self.assertEqual(held["objective"], on["questions"][0], "same key, same objective")
        self.assertIn(probe, held["instructions"])
        self.assertNotIn(on["questions"][1], held["instructions"], "never names the next key")
        self.assertNotIn("how many calls", held["instructions"].split(probe)[-1].lower())
        self.assertEqual(held["answer_reasks"], {"k1": 1})
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"])
        words = self.words(on, "k1")
        self.assertIn(first, words, "the first answer's facts are kept")
        self.assertIn(answer, words)
        self.assertEqual(on["trace"][1]["objective"], on["questions"][1])
        self.assertEqual(on["s13"], ["general_hold", "general_response_accepted"])
        self.assertEqual(on["ledger"], (1, 0))
        self.assertIsNone(on["held"], "teardown: nothing left held")
        # Baseline: the half answer commits and the call moves on.
        self.assertEqual(off["keys"], ["k1", "k2"])
        self.assertEqual(off["s13"], [])

    def test_owner_script_expected_ctc_without_flexibility(self):
        self.QUESTIONS = (("k1", Q["q7"]), ("k2", NEXT_Q))
        off, on = self.case(["My expected CTC is 6 lakhs.", "It is a little negotiable."])
        self.assertEqual(on["trace"][0]["fallback"], line("q7.stance", Q["q7"]))
        self.assertNotRegex(on["trace"][0]["fallback"], r"\d|lakh", "never restates the figure")
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn("6 lakhs", self.words(on, "k1"))
        self.assertEqual(on["trace"][1]["objective"], on["questions"][1])
        self.assertEqual(on["drift_reasks"], {}, "no delivery-gate drift re-ask after the probe")
        self.assertEqual(on["interrupt_reasks"], {})
        self.assertEqual(on["answer_reasks"], {"k1": 1}, "only the one follow-up was counted")

    def test_owner_script_declined_part_is_never_repeated(self):
        off, on = self.case(["I used to handle around 120 calls daily.",
                             "I'd rather not say that."])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"], "the calls part was answered")
        self.assertEqual(on["s13"], ["general_hold", "general_slot_unresolved"])
        probe = line("q3.talk_time", Q["q3"])
        self.assertNotIn(probe, on["trace"][1]["instructions"], "no second ask after a decline")
        self.assertEqual(on["trace"][1]["objective"], on["questions"][1])

    def test_owner_script_complete_one_word_answer_is_accepted(self):
        self.QUESTIONS = (("k1", Q["q8"]), ("k2", NEXT_Q))
        off, on = self.case(["Immediately."])
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s13"], [])

    def test_half_answer_then_still_missing_advances_once_honestly(self):
        off, on = self.case(["I used to handle around 120 calls daily.", "Mostly inbound ones."])
        self.assertEqual(on["keys"], ["k1"], "advance exactly once")
        self.assertEqual(on["s13"], ["general_hold", "general_slot_unresolved"])
        self.assertEqual(on["ledger"], (1, 0))
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertIn("Mostly inbound ones.", self.words(on, "k1"))

    def test_controls_match_baseline_exactly(self):
        ran = 0
        for shape, reply in CONTROLS:
            self.QUESTIONS = (("k1", Q[shape]), ("k2", NEXT_Q))
            with self.subTest(shape=shape, reply=reply):
                off, on = self.case([reply])
                for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
                    self.assertEqual(on[key], off[key], key)
                self.assertEqual(on["trace"][-1]["instructions"], off["trace"][-1]["instructions"])
                self.assertNotIn("general_hold", on["s13"])
                self.assertEqual(on["ledger"][0] - on["ledger"][1], 0)
                ran += 1
        self.assertEqual(ran, len(CONTROLS))

    def test_unsupported_candidate_specific_question_is_never_probed(self):
        self.QUESTIONS = (("k1", CUSTOM_Q), ("k2", NEXT_Q))
        off, on = self.case(["I asked about their budget and offered an EMI option."])
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s13"], [])

    def test_intro_never_asks_for_more_autobiography(self):
        self.QUESTIONS = (("k1", Q["q1"]), ("k2", NEXT_Q))
        off, on = self.case(["I am Ravi."])
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s13"], [])

    def test_recoverable_challenge_cases_recover_evidence(self):
        recovered, emitted, justified, unimproved = 0, 0, 0, []
        for shape, reply, slot, answer in CHALLENGE:
            self.QUESTIONS = (("k1", Q[shape]), ("k2", NEXT_Q))
            result = self.run_virtual(lambda clock: self.run_turns(clock, [reply, answer]), ON)
            emitted += result["s13"].count("general_hold")
            justified += result["trace"][0]["fallback"] == line(slot, Q[shape])
            baseline = self.run_virtual(lambda clock: self.run_turns(clock, [reply]), OFF)
            ok = (
                result["keys"] == ["k1"]
                and reply in self.words(result, "k1") and answer in self.words(result, "k1")
                and result["s13"] == ["general_hold", "general_response_accepted"]
                and result["trace"][1]["objective"] == result["questions"][1]
            )
            recovered += ok
            # No increased missingness: never worse than baseline's commit of
            # the half answer. A case whose durable disposition did NOT improve
            # (inherited recording rules, such as a bare reply with no topic
            # overlap) is counted separately, never folded into "recovered".
            self.assertIn(result["outcomes"], (["asked_answered"], baseline["outcomes"][:1]),
                          (shape, reply))
            if result["outcomes"] != ["asked_answered"]:
                unimproved.append((shape, reply))
        self.assertGreaterEqual(len(CHALLENGE), 20)
        self.assertEqual(emitted, len(CHALLENGE))
        self.assertEqual(justified, emitted, "every probe asks exactly the labelled missing part")
        self.assertEqual(recovered, len(CHALLENGE), "every missing part is recovered as evidence")
        self.assertEqual(unimproved, UNIMPROVED_DISPOSITIONS,
                         "evidence recovered but the durable disposition stayed baseline's")

    def test_per_call_cap_is_three_then_bounded_advance(self):
        self.QUESTIONS = (("k1", Q["q3"]), ("k2", Q["q7"]), ("k3", Q["q9"]), ("k4", Q["q10"]),
                          ("k5", NEXT_Q))
        turns = ["Around 120 calls daily.", "About three hours.",
                 "My expected CTC is 6 lakhs.", "Slightly negotiable.",
                 "Yes", "Near HSR Layout.",
                 "I handled UPSC courses."]
        off, on = self.case(turns)
        self.assertEqual(on["ledger"], (3, 0))
        self.assertEqual(on["s13"].count("general_hold"), 3)
        self.assertEqual(on["s13"][-1], "general_exhausted")
        self.assertEqual(on["keys"], ["k1", "k2", "k3", "k4"])
        self.assertEqual(on["consumed"][-1].action, "general_exhausted")
        self.assertEqual(on["outcomes"][-1], "asked_answered", "the supplied part is accepted")

    def test_one_spontaneous_probe_per_key_across_s07_and_s13(self):
        self.QUESTIONS = (("k1", Q["q7"]), ("k2", NEXT_Q))
        # S07 legitimately differs from baseline here (child-OFF keeps it on).
        off, on = self.case([s07.UNRELATED, "Negotiable."], s06_controls=True)
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["s13"], ["general_exhausted"])
        self.assertEqual(on["ledger"], (1, 1))
        self.assertEqual(on["keys"], ["k1"])

    def test_existing_answer_and_combined_budgets_are_shared(self):
        for seed in ({"_answer_reask_counts": {"k1": 2}},
                     {"_answer_reask_counts": {"k1": 1}, "_ask_drift_reask_counts": {"k1": 2}}):
            with self.subTest(seed=seed):
                off, on = self.case(["Around 120 calls daily."], seed=seed)
                self.assertEqual(on["keys"], ["k1"])
                self.assertEqual(on["s13"], ["general_exhausted"])
                self.assertEqual(on["ledger"], (0, 0), "no allowance spent without a probe")
                self.assertEqual(on["answer_reasks"], seed["_answer_reask_counts"])

    def test_pool_spent_elsewhere_leaves_no_probe(self):
        off, on = self.case(["Around 120 calls daily."],
                            ledger_seed=(("x:1:k7", "k7"), ("x:2:k8", "k8"), ("x:3:k9", "k9")))
        self.assertEqual(on["s13"], ["general_exhausted"])
        self.assertEqual(on["keys"], ["k1"])

    def test_protected_conflict_keeps_baseline(self):
        off, on = self.case(["Around 120 calls daily."], conflict=True)
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s13"], [])

    def test_undelivered_ask_is_not_probed(self):
        off, on = self.case(["Around 120 calls daily."], prompt="Thanks for sharing that with me.")
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertNotIn("general_hold", on["s13"])

    def test_correction_after_probe_keeps_every_value_on_one_key(self):
        self.QUESTIONS = (("k1", Q["q7"]), ("k2", NEXT_Q))
        first, correction = "Expected is 8 lakhs.", "Sorry, I meant 9 lakhs, and it's negotiable."
        off, on = self.case([first, correction])
        words = self.words(on, "k1")
        self.assertIn(first, words)
        self.assertIn(correction, words)
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["answer_reasks"], {"k1": 1})


class TestGeneralFollowupRaces(_S13Coordinator):
    def test_split_final_supplying_the_part_cuts_the_unplayed_probe(self):
        first, rest = "I used to handle around 120 calls daily.", "and about three hours of talk time"
        off, on = self.case([first], fragment=(0, rest))
        self.assertEqual(on["keys"], ["k1"])
        words = self.words(on, "k1")
        self.assertIn(first, words)
        self.assertIn(rest, words)
        self.assertEqual(on["s13"], ["general_hold", "general_fragment_resolved",
                                     "general_response_accepted"])
        self.assertEqual(on["ledger"], (1, 0), "an unheard attempt is spent, not refunded")
        self.assertEqual(on["trace"][0]["objective"], on["questions"][1])

    def test_split_final_still_missing_keeps_the_held_line(self):
        first = "I used to handle around 120 calls daily."
        rest = "Most of them were inbound calls from parents."
        off, on = self.case([first, "About three hours."], fragment=(0, rest))
        held = on["trace"][0]
        self.assertEqual(held["keys"], [])
        self.assertEqual(held["fallback"], line("q3.talk_time", Q["q3"]))
        self.assertEqual(held["answer_reasks"], {"k1": 1}, "no second count")
        self.assertEqual(on["s13"], ["general_hold", "general_fragment_kept",
                                     "general_response_accepted"])
        self.assertEqual(on["ledger"], (1, 0))
        self.assertEqual(on["keys"], ["k1"])
        words = self.words(on, "k1")
        for part in (first, rest, "About three hours."):
            self.assertIn(part, words)

    def test_short_fragment_before_audio_reasks_only_the_missing_part(self):
        # The inherited not-yet-delivered path owns a short fragment (one
        # interrupted re-ask, same counter): it asks the missing part only.
        first, rest = "I used to handle around 120 calls daily.", "mostly inbound ones"
        off, on = self.case([first, "About three hours."], fragment=(0, rest))
        ask = slots.followup_ask(slots.resolve_question_spec(Q["q3"]), "q3.talk_time")[1]
        self.assertEqual(on["trace"][0]["fallback"], ask)
        self.assertNotIn(on["questions"][0], on["trace"][0]["instructions"].split("cut off")[-1])
        self.assertEqual(on["s13"], ["general_hold", "general_interrupted_reask",
                                     "general_response_accepted"])
        self.assertEqual(on["interrupt_reasks"], {"k1": 1})
        self.assertEqual(on["ledger"], (1, 0))
        self.assertEqual(on["keys"], ["k1"])
        words = self.words(on, "k1")
        for part in (first, rest, "About three hours."):
            self.assertIn(part, words)

    def test_requested_repeat_of_the_probe_repeats_only_the_missing_part(self):
        off, on = self.case(["Around 120 calls daily.", "Can you repeat that please", "Three hours."],
                            s06_controls=True)
        ask = slots.followup_ask(slots.resolve_question_spec(Q["q3"]), "q3.talk_time")[1]
        self.assertTrue(on["trace"][1]["fallback"].endswith(ask), on["trace"][1]["fallback"])
        self.assertNotIn(on["questions"][0], on["trace"][1]["fallback"])
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn("Around 120 calls daily.", self.words(on, "k1"))
        self.assertLessEqual(on["answer_reasks"]["k1"], 2)
        self.assertEqual(on["ledger"], (1, 0))

    def test_interrupted_unheard_probe_is_spent_and_never_repeated(self):
        # The candidate talks over the follow-up and gives the missing part:
        # that IS the reply. k1 commits once with both parts; the same ask is
        # never spoken again (the owner's talk-over / repeat failure).
        first, barge = "Around 120 calls daily.", "About three hours."
        ask = slots.followup_ask(slots.resolve_question_spec(Q["q3"]), "q3.talk_time")[1]
        for guard in ("off", "on"):
            with self.subTest(s01=guard), patch.dict(
                    os.environ, {"PHONE_INTERRUPTED_CREDIT_GUARD": guard}):
                result = self.run_virtual(lambda clock: self.run_turns(
                    clock, [first, barge], interrupt_probe=True), ON)
                self.assertEqual(result["s13"].count("general_hold"), 1)
                self.assertNotIn("general_interrupted_reask", result["s13"])
                self.assertEqual(result["ledger"], (1, 0), "not refunded")
                self.assertEqual(result["keys"], ["k1"], "committed exactly once")
                self.assertEqual(result["outcomes"], ["asked_answered"])
                words = self.words(result, "k1")
                self.assertIn(first, words)
                self.assertIn(barge, words)
                after = result["trace"][1]
                self.assertNotIn(ask, after["fallback"] or "")
                self.assertNotIn(ask, after["instructions"])
                self.assertEqual(after["objective"], result["questions"][1])
                self.assertLessEqual(result["answer_reasks"].get("k1", 0), 2)

    def test_barge_in_decline_of_the_probe_is_never_asked_again(self):
        ask = slots.followup_ask(slots.resolve_question_spec(Q["q3"]), "q3.talk_time")[1]
        result = self.run_virtual(lambda clock: self.run_turns(
            clock, ["Around 120 calls daily.", "I'd rather not say that."],
            interrupt_probe=True), ON)
        self.assertEqual(result["keys"], ["k1"])
        self.assertNotIn("general_interrupted_reask", result["s13"])
        self.assertNotIn(ask, result["trace"][1]["fallback"] or "")
        self.assertIn("Around 120 calls daily.", self.words(result, "k1"))

    def test_barge_in_without_the_part_reasks_only_the_missing_part_once(self):
        ask = slots.followup_ask(slots.resolve_question_spec(Q["q3"]), "q3.talk_time")[1]
        result = self.run_virtual(lambda clock: self.run_turns(
            clock, ["Around 120 calls daily.", "Mostly inbound ones.", "About three hours."],
            interrupt_probe=True), ON)
        self.assertEqual(result["trace"][1]["fallback"], ask)
        self.assertNotIn(result["questions"][0], result["trace"][1]["fallback"])
        self.assertEqual(result["s13"].count("general_interrupted_reask"), 1)
        self.assertEqual(result["keys"], ["k1"])
        words = self.words(result, "k1")
        for part in ("Around 120 calls daily.", "Mostly inbound ones.", "About three hours."):
            self.assertIn(part, words)

    def test_presence_checks_after_probe_keep_the_answered_key_answered(self):
        # A spent S06 presence allowance never turns the held, answered words
        # into an unanswered key (OFF and S06/S07-only record it answered).
        turns = ["I used to handle around 120 calls daily.", "Hello?", "Hello", "Three hours."]
        off, on = self.case(turns, s06_controls=True)
        child_off = self.run_virtual(lambda clock: self.run_turns(clock, turns), CHILD_OFF)
        for result in (off, child_off, on):
            self.assertEqual(result["outcomes"][0], "asked_answered")
            self.assertEqual(result["keys"][0], "k1")
        self.assertIn("I used to handle around 120 calls daily.", self.words(on, "k1"))
        self.assertIn("general_repeat_exhausted_kept", on["s13"])
        bot = [text for speaker, text in on["boundaries"][0][3] if speaker == "bot"]
        self.assertEqual(bot, [on["questions"][0]], "the boundary prompt is the planned question")

    def test_hesitation_after_probe_rearms_only_the_missing_part(self):
        probe = line("q3.talk_time", Q["q3"])
        off, on = self.case(["Around 120 calls daily.", "Hmm okay."])
        snapshot = on["trace"][1]["fallback"]
        self.assertEqual(snapshot, probe)
        self.assertNotIn(on["questions"][0], snapshot)
        self.assertEqual(on["keys"], [], "a hesitation never commits")

    def test_requested_repeat_fallback_without_prefix_is_the_missing_part(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Around 120 calls daily.")
                self.deliver(hooks, agent._endpointing_reply_snapshot.get("fallback") or "")
                await self.turn(hooks, "Can you repeat that please")
                return dict(agent._endpointing_reply_snapshot)
            finally:
                await self.close(hooks)
        snapshot = self.run_virtual(scenario, ON)
        ask = slots.followup_ask(slots.resolve_question_spec(Q["q3"]), "q3.talk_time")[1]
        self.assertEqual(snapshot.get("fallback_without_prefix"), ask)

    def test_call_ending_during_the_probe_commits_the_held_answer_once(self):
        first = "I used to handle around 120 calls daily."
        cases = (
            ("hangup", [first], None),
            ("silence", [first], None),
            ("candidate_end", [first, "I want to end this call now."], None),
            ("hangup", [first, "I am not interested anymore, please don't call me again."], None),
            ("hangup", [first, "Can you repeat that please"], None),
        )
        for end, turns, residency in cases:
            with self.subTest(end=end, turns=len(turns)):
                def run(profile):
                    with patch.object(agent_mod, "SESSION_MAX_RESIDENCY_SEC",
                                      residency or agent_mod.SESSION_MAX_RESIDENCY_SEC):
                        return self.run_virtual(lambda clock: self.run_turns(
                            clock, turns, end="hangup" if end == "hangup" else "silence"), profile)
                off, on = run(OFF), run(ON)
                self.assertEqual(off["keys"], ["k1"])
                self.assertEqual(on["held_before_end"], "k1", "the probe was pending at the end")
                self.assertEqual(on["keys"], ["k1"], "committed exactly once")
                self.assertEqual(on["outcomes"], off["outcomes"])
                self.assertEqual(on["outcomes"], ["asked_answered"])
                self.assertIn(first, self.words(on, "k1"))
                self.assertIn("general_terminal_flush", on["s13"])
                self.assertIsNone(on["held"])
                self.assertEqual(on["terminal"], off["terminal"])
                for profile in (MASTER_OFF, PREREQ_OFF):
                    self.assertEqual(self._comparable(run(profile)), self._comparable(off))

    def test_previous_commit_in_flight_abstains(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            blocker = asyncio.get_running_loop().create_task(asyncio.sleep(.5))
            agent._commit_tasks.add(blocker)
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Around 120 calls daily.")
                await asyncio.sleep(1.5)
                return _categories(hooks), list(client.committed_keys), \
                    agent._spontaneous_probe_ledger.total
            finally:
                await asyncio.gather(blocker, return_exceptions=True)
                await self.close(hooks)
        off = self.run_virtual(scenario, OFF)
        on = self.run_virtual(scenario, ON)
        self.assertEqual(on[0], ["general_owner_unsettled"])
        self.assertEqual(on[1], off[1])
        self.assertEqual(on[2], 0)

    def test_late_withdrawal_or_callback_after_probe_is_protected(self):
        # The protected flow owns the reply with its exact (Legal-owned or
        # inherited) copy; no second probe; the held words are never committed
        # under another key (a withdrawal skips commits, as baseline does).
        for second in ("I am not interested anymore, please don't call me again.",
                       "Can you call me back later? I'm busy right now."):
            with self.subTest(second=second):
                off = self.run_virtual(lambda clock: self.run_turns(
                    clock, ["Around 120 calls daily.", second]), OFF)
                on = self.run_virtual(lambda clock: self.run_turns(
                    clock, ["Around 120 calls daily.", second]), ON)
                self.assertEqual(on["trace"][1]["fallback"], off["trace"][1]["fallback"])
                self.assertEqual(on["s13"], ["general_hold"])
                self.assertEqual(on["ledger"], (1, 0))
                self.assertNotIn("k2", on["keys"])
                self.assertLessEqual(on["keys"].count("k1"), 1)

    def test_held_general_decision_never_commits(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Around 120 calls daily.")
                held = agent._clarification_decision[0]
                boundary = {
                    "question": state.question_at(0), "prompt": state.question_at(0).spoken_text,
                    "candidate": "Around 120 calls daily.", "expected_index": 0,
                    "ask_delivered": True, "source_event_id": phone.plan_source_event_id("k1"),
                    "exchange_id": held.exchange_id, "input_revision": held.revision,
                    "clarification_decision": held,
                    "answer_disposition": phone.PHONE_ANSWER_ANSWERED,
                }
                await agent._commit_after_reply(boundary)
                await asyncio.sleep(.2)
                return held, list(client.committed_keys), _categories(hooks)
            finally:
                await self.close(hooks)
        held, keys, categories = self.run_virtual(scenario, ON)
        self.assertEqual((held.action, held.missing_slot), ("general_hold", "q3.talk_time"))
        self.assertEqual(keys, [])
        self.assertIn("general_hold_commit_skipped", categories)

    def test_counters_never_reset_on_later_finals(self):
        self.QUESTIONS = (("k1", Q["q3"]), ("k2", Q["q7"]), ("k3", NEXT_Q))
        off, on = self.case(["Around 120 calls daily.", "Three hours.",
                             "My expected CTC is 6 lakhs.", "Negotiable."])
        self.assertEqual(on["answer_reasks"], {"k1": 1, "k2": 1})
        self.assertEqual(on["ledger"], (2, 0))
        self.assertEqual(on["keys"], ["k1", "k2"])


class TestGeneralFollowupAdmission(_S13Coordinator):
    def test_no_new_probe_at_or_after_420_s_connected(self):
        def late(agent, hooks):
            agent._probe_clock["started_mono"] = agent_mod._monotonic() - 430.0
        off, on = self.case(["Around 120 calls daily."], setup=late)
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["s13"], ["general_connected_elapsed"])

    def test_no_new_probe_once_the_episode_used_45_s(self):
        def long_episode(agent, hooks):
            agent._probe_clock["episode_mono"]["k1"] = agent_mod._monotonic() - 50.0
        off, on = self.case(["Around 120 calls daily."], setup=long_episode)
        self.assertEqual(on["keys"], off["keys"])
        self.assertEqual(on["s13"], ["general_episode_elapsed"])

    def test_unknown_connected_time_refuses(self):
        type(self).COORDINATOR_EXTRA = {"connected_anchor_ms": [None]}
        try:
            off, on = self.case(["Around 120 calls daily."])
            self.assertEqual(on["keys"], off["keys"])
            self.assertEqual(on["s13"], ["general_time_unknown"])
        finally:
            type(self).COORDINATOR_EXTRA = {}

    def test_restored_progress_gets_a_fresh_allowance_for_the_entry_key(self):
        # Lane L (owner 2026-11-29): a coordinator entered on restored progress
        # (reconnect / retry) gets a fresh per-leg allowance; only the entry
        # key (owed at the restored cursor) can have been probed before, and
        # that is logged. Default PHONE_RECONNECT_PROBES (unset = fresh).
        self.QUESTIONS = (("k0", NEXT_Q), ("k1", Q["q3"]), ("k2", NEXT_Q))
        type(self).STATE_EXTRA = {"cursor": 1, "completed": ["k0"]}
        try:
            with patch.dict(os.environ):
                os.environ.pop("PHONE_RECONNECT_PROBES", None)
                off, on = self.case(["Around 120 calls daily."])
            self.assertEqual(off["keys"], ["k1"])
            self.assertEqual(on["keys"], [], "the follow-up holds k1")
            self.assertEqual(on["held"], "k1")
            self.assertEqual(on["s13"], ["general_hold", "general_reconnect_entry_key"])
            self.assertEqual(on["ledger"], (1, 0))
        finally:
            type(self).STATE_EXTRA = {}

    def test_restored_progress_disables_new_probes_under_the_rollback_value(self):
        # PHONE_RECONNECT_PROBES=none: the earlier rule. A coordinator entered
        # on restored progress cannot know the allowance already spent: no
        # new optional probe.
        self.QUESTIONS = (("k0", NEXT_Q), ("k1", Q["q3"]), ("k2", NEXT_Q))
        type(self).STATE_EXTRA = {"cursor": 1, "completed": ["k0"]}
        try:
            with patch.dict(os.environ, {"PHONE_RECONNECT_PROBES": "none"}):
                off, on = self.case(["Around 120 calls daily."])
            self.assertEqual(on["keys"], off["keys"])
            self.assertEqual(on["s13"], ["general_budget_unknown"])
            self.assertEqual(on["ledger"], (0, 0))
        finally:
            type(self).STATE_EXTRA = {}


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
