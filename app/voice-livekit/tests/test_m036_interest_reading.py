"""The opening interest check: the deterministic first reading (A3) and the lines."""

from __future__ import annotations

import os
import unittest
from unittest.mock import patch

import gate_judge
import phone
import phone_interest as pi

Y, N, B, J = pi.INTERESTED, pi.NOT_INTERESTED, pi.BARE_NO, None

#: (reply, expected): English, Hinglish, STT-style lower case without punctuation.
TABLE = [
    ("Yes.", Y), ("yes", Y), ("Yeah", Y), ("yep", Y), ("Sure.", Y), ("ok", Y), ("Okay.", Y),
    ("Of course.", Y), ("Definitely", Y), ("Go ahead.", Y), ("yes go ahead", Y), ("Yes please", Y),
    ("Yes sir", Y), ("yes maam", Y), ("Yes, I am interested.", Y), ("im interested", Y), ("Interested.", Y),
    ("yes yes", Y), ("Sure, tell me.", Y), ("yeah sure", Y), ("Sounds good.", Y),
    ("Haan.", Y), ("haan ji", Y), ("Ji haan", Y), ("haanji", Y), ("theek hai", Y), ("thik hai batao", Y),
    ("chalega", Y), ("bilkul", Y), ("interested hoon", Y), ("haan bolo", Y), ("haan batao", Y),
    ("No problem.", Y), ("no problem go ahead", Y), ("No worries", Y), ("Why not.", Y), ("not bad", Y),
    ("no issues", Y),
    ("Not interested.", N), ("not interested", N), ("No thanks.", N), ("no thank you", N),
    ("No thanks, I'm happy where I am.", N), ("I'm not looking.", N), ("not looking", N),
    ("Interested nahi hoon.", N), ("nahi chahiye", None), ("mujhe nahi chahiye", None), ("yeh job nahi chahiye", N),
    ("I don't want this recorded.", None), ("record mat karo", None), ("I don't want it.", None), ("call mat karo", None), ("koi interest nahi", N),
    ("Not for me.", N), ("I'm happy with my current job", N),
    ("No.", B), ("no", B), ("Nope.", B), ("Nahi.", B), ("nahin", B), ("No no.", B), ("nahi nahi", B),
    ("Not really.", B),
    ("Okay, who is this?", J), ("Yes, but what is the salary?", J), ("who is this", J), ("What is this about?", J),
    ("kaun bol raha hai", J), ("kya hai yeh", J), ("Which company?", J), ("how did you get my number", J),
    ("Hello?", J), ("hello hello", J), ("Hi", J), ("Yes but I am busy", J), ("haan lekin abhi nahi", J),
    ("I am busy, call me later.", J), ("abhi nahi", J), ("Not now.", J), ("call me tomorrow", J),
    ("No, not now.", J), ("I'm driving.", J), ("Yes, I have been in sales for five years at Byjus.", J),
    ("hmm", J), ("", J), ("Don't record this call.", J), ("Please don't call me again.", J),
    ("This is his brother speaking.", J), ("No... actually yes, go ahead.", J),
]


class DeterministicReading(unittest.TestCase):
    def test_table_of_phrasings(self):
        self.assertGreaterEqual(len(TABLE), 80)
        wrong = [(t, want, pi.deterministic_reading(t)) for t, want in TABLE if pi.deterministic_reading(t) != want]
        self.assertEqual(wrong, [])

    def test_soft_no_never_reads_no(self):
        for text in ("no problem", "no issues", "no worries", "why not", "not bad"):
            self.assertNotIn(pi.deterministic_reading(text), (N, B), text)


class Switch(unittest.TestCase):
    def test_needs_the_agent_flag_the_child_and_the_master(self):
        env = {"PHONE_M036_BUNDLE": "on", pi.FLAG: "on"}
        with patch.dict(os.environ, env, clear=False):
            self.assertTrue(pi.interest_check_enabled(True))
            self.assertFalse(pi.interest_check_enabled(False))
            self.assertFalse(pi.interest_check_enabled(None))
            self.assertFalse(pi.interest_check_enabled("true"))
        with patch.dict(os.environ, {**env, pi.FLAG: "off"}, clear=False):
            self.assertFalse(pi.interest_check_enabled(True))
        with patch.dict(os.environ, {**env, "PHONE_M036_BUNDLE": "off"}, clear=False):
            self.assertFalse(pi.interest_check_enabled(True))


class Lines(unittest.TestCase):
    ROLE = "Sales Program Advisor"

    def test_identity_fallback_with_reason(self):
        self.assertEqual(pi.identity_text_with_reason("Asha", self.ROLE),
                         "Hi, this is Christy from Interview Kickstart, calling about the Sales Program Advisor "
                         "role. Am I speaking to Asha?")
        self.assertIsNone(pi.identity_text_with_reason("Asha", ""))
        line = pi.identity_text_with_reason("Asha", self.ROLE)
        self.assertIsNone(phone.phone_identity_draft_rejection(line, introduced=False))
        self.assertNotIn("application", line.lower())

    def test_interest_line_fixed_fallback(self):
        # Addendum 2 X1: model-worded each call; this is the fixed fallback.
        self.assertEqual(pi.interest_line_text(self.ROLE),
                         "Just to confirm, this is about the Sales Program Advisor role at Interview Kickstart. "
                         "Your background stood out to our hiring team for this role, so I wanted to speak with "
                         "you. Would you be interested in taking this further?")
        self.assertIsNone(pi.interest_line_text(" "))

    def test_interest_line_instruction_has_the_approved_content(self):
        text = pi.interest_line_instruction(self.ROLE)
        for must in ('"Sales Program Advisor" role at Interview Kickstart', "word for word",
                     "their background stood out to the hiring team for this role and that is why you wanted to "
                     "speak with them",
                     "whether they would be interested in taking this further", "Do NOT greet them again",
                     "Exactly one question, and it is the last thing you say", pi.SOURCE_NEUTRAL_RULE):
            self.assertIn(must, text)
        self.assertNotIn("came across their", text)
        import hashlib
        self.assertEqual(hashlib.sha256(text.encode()).hexdigest()[:12], "f064b34d2381")

    def test_addendum3_source_claims_are_rejected(self):
        base = ("This is about the Sales Program Advisor role at Interview Kickstart, and {} looks like a strong "
                "match. Would you be interested in taking this further?")
        self.assertTrue(pi.interest_line_clean(base.format("your profile"), self.ROLE))
        for claim in ("the profile you applied with", "your application", "the profile we came across",
                      "the profile we found your way", "the profile we sourced", "your Naukri profile",
                      "your LinkedIn profile", "your Indeed profile", "the profile you were referred with",
                      "your profile in our database", "your profile on the portal", "the profile you are applying with",
                      "the profile we saw your profile on"):
            line = base.format(claim)
            self.assertTrue(pi.has_source_claim(line), claim)
            self.assertFalse(pi.interest_line_clean(line, self.ROLE), claim)
        self.assertFalse(pi.has_source_claim(pi.interest_line_text(self.ROLE)))
        self.assertFalse(pi.has_source_claim(pi.INTEREST_DECISION_FALLBACK_TEXT))
        self.assertFalse(pi.has_source_claim(pi.INTEREST_SILENCE_NUDGE_TEXT))
        self.assertFalse(pi.has_source_claim(pi.INTEREST_DECLINED_FALLBACK_TEXT))

    def test_addendum3_every_interest_turn_carries_the_source_neutral_rule(self):
        for text in (pi.INTEREST_ANSWER_INSTRUCTION, pi.INTEREST_DECIDE_INSTRUCTION, pi.INTEREST_REASK_INSTRUCTION,
                     pi.INTEREST_CLARIFY_INSTRUCTION, pi.INTEREST_CLARIFY_REASK_INSTRUCTION,
                     pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, pi.yes_turn_rider()):
            self.assertIn(pi.SOURCE_NEUTRAL_RULE, text)
        answer = pi.INTEREST_ANSWER_INSTRUCTION
        self.assertNotIn("came across their profile", answer)
        self.assertIn("don't have the details of how their profile reached the team", answer)
        self.assertIn("their background stood out for this role", answer)
        self.assertIsNone(pi.interest_line_instruction(""))

    def test_interest_line_check(self):
        good = ("This is about the Sales Program Advisor role at Interview Kickstart, and your profile looks "
                "like a strong match. Would you be interested in taking this further?")
        self.assertTrue(pi.interest_line_clean(good, self.ROLE))
        self.assertTrue(pi.interest_line_clean(pi.interest_line_text(self.ROLE), self.ROLE))
        for bad in (
            good.replace("Sales Program Advisor", "Sales Advisor"),            # role renamed
            "Hi again! " + good,                                                # greets
            good + " Also, what is your current CTC?",                         # two questions
            "This is about the Sales Program Advisor role. Tell me about your last job.",  # no closed ask
        ):
            self.assertFalse(pi.interest_line_clean(bad, self.ROLE), bad)

    def test_decision_fallback_is_the_short_ask(self):
        # R6 / W1: the fallback for answer / decide / re-ask / clarifier turns.
        self.assertEqual(pi.INTEREST_DECISION_FALLBACK_TEXT, "Would you be interested in taking this further?")
        self.assertEqual(pi.INTEREST_SILENCE_NUDGE_TEXT,
                         "Are you still there? Would you be interested in taking this further?")

    def test_r1_recording_and_call_words_abstain(self):
        for text in ("I don't want this recorded.", "I don't want this call recorded", "record mat karo",
                     "call mat karo", "nahi chahiye", "I don't want it.", "don't call this number",
                     "I don't consent", "no permission", "my data is private"):
            self.assertIsNone(pi.deterministic_reading(text), text)
        for text in ("I don't want this job.", "naukri nahi chahiye", "I don't want a change"):
            self.assertEqual(pi.deterministic_reading(text), pi.NOT_INTERESTED, text)

    def test_r2_after_clarifier_only_explicit_phrases(self):
        for text in ("yes", "no", "haan", "nahi", "okay"):
            self.assertIsNone(pi.explicit_after_clarifier(text), text)
        self.assertEqual(pi.explicit_after_clarifier("Not interested."), pi.NOT_INTERESTED)
        self.assertEqual(pi.explicit_after_clarifier("Yes, I'm interested."), pi.INTERESTED)

    def test_r3_short_negative(self):
        for text in ("no", "nah", "no no", "nahi ji"):
            self.assertTrue(pi.short_negative(text), text)
        for text in ("not interested", "No thanks", "I'm not looking for anything right now at all"):
            self.assertFalse(pi.short_negative(text), text)

    def test_fixed_outro_is_exact(self):
        self.assertEqual(pi.INTEREST_DECLINED_FALLBACK_TEXT,
                         "No problem at all, thanks for your time. Take care, bye.")

    def test_answer_instruction_pins_do_not_invent(self):
        text = pi.INTEREST_ANSWER_INSTRUCTION
        for must in ("ONLY the role description", "Never", "invent", "pay", "location", "timings",
                     "never name a website", "come before any tone or style guidance",
                     # A8 + addendum 3: never a source claim either way.
                     "do not say they applied", "came across, saw or sourced", "database or person"):
            self.assertIn(must, text)


class JudgePhase(unittest.TestCase):
    def test_interest_phase_has_its_own_prompt_and_other_phases_are_untouched(self):
        req = lambda phase: gate_judge.GateJudgeRequest(phase=phase, bot_line="x", utterances=(), first_name="A")
        self.assertIn(gate_judge.PHASE_INTEREST, gate_judge.JUDGE_PHASES)
        self.assertNotIn(gate_judge.PHASE_INTEREST, gate_judge.PHASES)  # the recorded bank's phases
        self.assertNotEqual(gate_judge.INTEREST_PROMPT_VERSION, gate_judge.PROMPT_VERSION)
        for phase in gate_judge.JUDGE_PHASES:
            prompt = gate_judge.judge_system_prompt(req(phase))
            if phase == gate_judge.PHASE_INTEREST:
                self.assertIn("asked whether they are interested in it", prompt)
            else:
                self.assertIs(prompt, gate_judge._JUDGE_SYSTEM_PROMPT)  # noqa: SLF001
                self.assertEqual(gate_judge.prompt_version_for(req(phase)), gate_judge.PROMPT_VERSION)

    def test_interest_intents_only_in_the_interest_phase(self):
        out = '{"intent":"not_interested","evidence":"not interested","confidence":0.9}'
        self.assertEqual(gate_judge.parse_judge_output(out, interest=True).intent, "not_interested")
        self.assertIsInstance(gate_judge.parse_judge_output(out), gate_judge.JudgeUnavailable)
        self.assertNotIn("not_interested", gate_judge.INTENTS)
        self.assertFalse(gate_judge.evidence_names_a_label("not interested"))


if __name__ == "__main__":
    unittest.main()


import asyncio  # noqa: E402
import types  # noqa: E402
from unittest import mock  # noqa: E402

from tests.test_phone_conversational_gate import NAME, _GateHarness, _RecordingClient  # noqa: E402


class _RoleClient(_RecordingClient):
    async def consent_and_start_assessment(self, _attempt, _session, _epoch):
        return types.SimpleNamespace(
            ok=True, role_title="Sales Program Advisor", status="ok", assessment_id="as1",
            plan=None, questions=(), cursor=0, role_focus=None,
        )


class GateGreetingAndInterestLine(unittest.IsolatedAsyncioTestCase):
    """IC3: through the REAL run_phone_gate (conversational flow)."""

    def setUp(self):
        patcher = mock.patch.dict(os.environ, {"PHONE_GATE_FLOW": "conversational"})
        patcher.start()
        self.addCleanup(patcher.stop)

    async def gate(self, h, **overrides):
        prefetch = mock.MagicMock(return_value=None)
        kwargs = dict(
            attempt_id="a1", client=_RoleClient(h),
            wait_for_participant=lambda: asyncio.sleep(0, result=object()),
            classify=h.classify, say=h.say, session_id="s1", epoch=1,
            next_candidate_turn=h.next_candidate_turn, speak_gate_line=h.speak_gate_line,
            mark_question_asked=h.mark_question_asked, candidate_name=NAME,
            start_q1_prefetch=prefetch,
        )
        kwargs.update(overrides)
        with mock.patch.object(phone, "_default_phone_identity_inference", h.infer):
            result = await phone.run_phone_gate(**kwargs)
        return result, prefetch

    async def test_off_is_today(self):
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        result, prefetch = await self.gate(h)
        self.assertFalse(result.interest_open)
        self.assertTrue(prefetch.called)
        self.assertIn(phone.phone_role_opening_text("Sales Program Advisor"), h.spoken)
        self.assertFalse(any("calling about" in line for line in h.spoken))

    async def test_on_names_the_role_and_asks_interest_in_the_role_slot(self):
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        result, prefetch = await self.gate(
            h, interest_check=True, reason_role_title="Sales Program Advisor")
        self.assertTrue(result.interest_open)
        self.assertFalse(prefetch.called, "no Q1 prefetch while the interest check is open")
        first = h.spoken[0]
        self.assertIn("calling about the Sales Program Advisor role", first)
        self.assertNotIn("application", first.lower())
        self.assertIn(pi.interest_line_text("Sales Program Advisor"), h.spoken)
        self.assertNotIn(phone.phone_role_opening_text("Sales Program Advisor"), h.spoken)
        # The consent line is the same Legal copy as today.
        self.assertIn(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT, h.spoken)

    async def test_identity_instruction_off_is_byte_identical(self):
        self.assertEqual(phone.phone_identity_instruction(NAME), phone.phone_identity_instruction(NAME, None))
        self.assertNotIn("calling about", phone.phone_identity_instruction(NAME))
        on = phone.phone_identity_instruction(NAME, "Sales Program Advisor")
        self.assertIn('"Sales Program Advisor" role', on)
        self.assertNotIn("Do NOT say why you are calling", on)

    async def test_a_draft_without_the_role_falls_back(self):
        self.assertEqual(phone.phone_identity_draft_rejection(
            "Hi, this is Christy from Interview Kickstart. Am I speaking to Priya?",
            introduced=False, role_title="Sales Program Advisor"), "no_role")


class ScenarioToolsIC6(unittest.TestCase):
    def test_scenarios_load_and_state_their_expectations(self):
        from tools import m036_interest_scenarios_build as build
        from tools import m036_phone_simulator as sim
        calls = sim.load_corpus(build.OUT)
        self.assertEqual(len(calls), len(build.SCENARIOS))
        for call in calls:
            source = __import__("json").loads((build.OUT / f"{call.source_id}.json").read_text(encoding="utf-8"))
            self.assertIn(source["expect"]["ending"], ("questions", "not_interested", "callback",
                                                       "consent_callback", "consent_refused"))
            flagged = (call.worker_context or {}).get("interest_check") is True
            self.assertEqual(flagged, call.source_id.startswith("ic-") and call.source_id != "ic-16-feature-off-baseline")

    def test_checker_reads_endings(self):
        from tools import m036_interest_scenarios_check as check
        no = {"variant": "on", "production_log_counts": {"phone_interest:not_interested": 1},
              "api": {"events": [{"event": "candidate.not_interested"}], "boundaries": []}}
        self.assertEqual(check.check_run(no, {"ending": "not_interested", "decisions": ["not_interested"]}), [])
        yes = {"variant": "on", "production_log_counts": {"phone_interest:interested": 1},
               "api": {"events": [{"event": "assessment.completed"}], "boundaries": [{"question_key": "q1"}]}}
        self.assertEqual(check.check_run(yes, {"ending": "questions", "decisions": ["interested"]}), [])
        self.assertTrue(check.check_run(yes, {"ending": "not_interested", "decisions": []}))
        off = {"variant": "off", "production_log_counts": {"phone_interest:interested": 1}, "api": {}}
        self.assertTrue(check.check_run(off, {}))
        # Addendum 1 W2: a busy reply recorded as a refusal fails; a refusal ending needs the event.
        refused = {"variant": "on", "production_log_counts": {"phone_consent_availability:clarifier": 1},
                   "api": {"events": [{"event": "disclosure.refused"}], "boundaries": []}}
        self.assertTrue(check.check_run(refused, {"ending": "consent_callback", "consent": ["clarifier"]}))
        self.assertEqual(check.check_run(refused, {"ending": "consent_refused", "consent": ["clarifier"]}), [])

    def test_judge_eval_uses_the_interest_prompt_bytes(self):
        from tools import m036_interest_judge_eval as ev
        self.assertGreaterEqual(len(ev.PHRASINGS), 80)
        body = gate_judge.build_judge_body(ev.request_for("Yes."), "m")
        self.assertEqual(body["messages"][0]["content"], gate_judge._INTEREST_SYSTEM_PROMPT)  # noqa: SLF001


class GateModelInterestLineX1(GateGreetingAndInterestLine):
    async def test_a_model_line_is_used_and_the_fallback_is_not_spoken(self):
        spoken_by_model = []

        async def speak(role):
            line = (f"This is about the {role} role at Interview Kickstart, and your profile looked like a good "
                    "match. Would you be interested in taking this further?")
            spoken_by_model.append(line)
            return line
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        result, _ = await self.gate(h, interest_check=True, reason_role_title="Sales Program Advisor",
                                    speak_interest_line=speak)
        self.assertTrue(result.interest_open)
        self.assertEqual(len(spoken_by_model), 1)
        self.assertNotIn(pi.interest_line_text("Sales Program Advisor"), h.spoken)

    async def test_a_failed_model_line_speaks_the_fixed_fallback(self):
        async def speak(_role):
            return None
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        await self.gate(h, interest_check=True, reason_role_title="Sales Program Advisor", speak_interest_line=speak)
        self.assertIn(pi.interest_line_text("Sales Program Advisor"), h.spoken)


class CallbackLegReturnCheck(GateGreetingAndInterestLine):
    """Decision 5: a callback the candidate asked for hears a short check."""

    def test_the_return_line(self):
        self.assertEqual(pi.interest_return_text("Sales Program Advisor"),
                         "Thanks for taking my call again. Is now a good time for a few minutes on the "
                         "Sales Program Advisor role?")
        self.assertFalse(pi.has_source_claim(pi.interest_return_text("Sales Program Advisor")))
        self.assertIsNone(pi.interest_return_text(""))

    def test_worker_context_parses_the_flag(self):
        import persistence
        ctx = persistence.parse_worker_context({
            "session_id": "s", "candidate_id": "c", "role_id": "r", "candidate_name": None, "room_name": "phone-x",
            "status": "waiting", "interest_check": True, "interest_callback_leg": True})
        self.assertTrue(ctx.interest_callback_leg)
        ctx = persistence.parse_worker_context({
            "session_id": "s", "candidate_id": "c", "role_id": "r", "candidate_name": None, "room_name": "phone-x",
            "status": "waiting"})
        self.assertFalse(ctx.interest_callback_leg)

    async def test_a_callback_leg_hears_the_return_check_not_the_interest_line(self):
        model = mock.AsyncMock(return_value="This is about the Sales Program Advisor role. Interested?")
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        result, _ = await self.gate(h, interest_check=True, reason_role_title="Sales Program Advisor",
                                    speak_interest_line=model, interest_return=True)
        self.assertTrue(result.interest_open, "the same interest reader reads the reply")
        self.assertIn(pi.interest_return_text("Sales Program Advisor"), h.spoken)
        self.assertNotIn(pi.interest_line_text("Sales Program Advisor"), h.spoken)
        model.assert_not_awaited()

    async def test_an_ordinary_leg_is_unchanged(self):
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        await self.gate(h, interest_check=True, reason_role_title="Sales Program Advisor")
        self.assertIn(pi.interest_line_text("Sales Program Advisor"), h.spoken)
        self.assertNotIn(pi.interest_return_text("Sales Program Advisor"), h.spoken)


class CallSummaryA13(unittest.TestCase):
    def test_the_fields(self):
        self.assertEqual(pi.call_summary(interest_on=True, interest_return=False, consent_availability=True), {
            "error_type": "phone_call_opener", "error_category": "interest_on", "schema": "pitch",
            "phase": "consent_availability"})
        self.assertEqual(pi.call_summary(interest_on=True, interest_return=True, consent_availability=False)["schema"],
                         "return_check")
        off = pi.call_summary(interest_on=False, interest_return=False, consent_availability=False)
        self.assertEqual((off["error_category"], off["schema"], off["phase"]), ("interest_off", "none", "consent_today"))

    def test_logged_once_per_leg_before_the_gate(self):
        import inspect
        import agent as agent_mod
        src = inspect.getsource(agent_mod)
        start = src.index('    async def _run_gate() -> "phone.PhoneGateResult":')
        head = src[start:start + 600]
        self.assertIn("phone_interest.call_summary(", head)
        self.assertLess(head.index("call_summary("), head.index("phone.run_phone_gate("))
        self.assertEqual(src.count("phone_interest.call_summary("), 1)


class RoleGroundingCold(unittest.TestCase):
    def test_cold_grounding_never_says_applied(self):
        self.assertNotEqual(phone.PHONE_ROLE_GROUNDING_COLD_TEXT, phone.PHONE_ROLE_GROUNDING_TEXT)
        self.assertIn("the role you applied for", phone.PHONE_ROLE_GROUNDING_TEXT)  # off: unchanged
        self.assertNotIn("applied for", phone.PHONE_ROLE_GROUNDING_COLD_TEXT)
        self.assertIn('say "this role" instead', phone.PHONE_ROLE_GROUNDING_COLD_TEXT)

    def test_swapped_only_with_the_opener(self):
        import inspect
        import agent as agent_mod
        src = inspect.getsource(agent_mod)
        i = src.index("    phone_instructions = _phone_instructions_text(instruction_state)")
        self.assertIn("    if interest_on:" + chr(10), src[i:i + 400])
        self.assertIn("phone.PHONE_ROLE_GROUNDING_COLD_TEXT", src[i:i + 400])
