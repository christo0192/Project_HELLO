"""M036 S25 (PHONE_CASUAL_ACKS): casual, lightly funny acknowledgements.

Owner decisions 2026-12-02 (C:\\tmp\\m036\\runs\\casual-ack-ATTACK.md): permission on at
most every other eligible question, no per-call cap, no length cap, no forbidden list,
the bot may judge on commute and place, and the S09 guard stands aside for the remark
on a permitted turn. Off (or master off, or S09 off): every byte as before.
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import phone  # noqa: E402
import phone_casual_acks as ca  # noqa: E402
import phone_warm_facts as wf  # noqa: E402

ON = {"PHONE_M036_BUNDLE": "on", "PHONE_WARM_FACTUAL_REPLIES": "on", "PHONE_CASUAL_ACKS": "on"}
OFF = {"PHONE_M036_BUNDLE": "on", "PHONE_WARM_FACTUAL_REPLIES": "on", "PHONE_CASUAL_ACKS": "off"}

NEXT_Q = "Are you currently living in Bangalore, and if so, which part of the city?"
ADVANCE = (
    "React briefly to one concrete detail from the candidate's answer. "
    "Then ask one clear question that reaches this authorized objective "
    "in your own words. Do not introduce another topic: " + NEXT_Q
)


def _env(values):
    return patch.dict(os.environ, values, clear=False)


class TestFlag(unittest.TestCase):
    def test_effective_only_with_master_child_and_s09(self):
        for master in ("on", "off", ""):
            for child in ("on", "off", "", "ON ", "true"):
                for s09 in ("on", "off"):
                    env = {"PHONE_M036_BUNDLE": master, "PHONE_CASUAL_ACKS": child,
                           "PHONE_WARM_FACTUAL_REPLIES": s09}
                    with self.subTest(env=env), _env(env):
                        expected = master == "on" and child.strip().lower() == "on" and s09 == "on"
                        self.assertEqual(ca.phone_casual_acks_enabled(), expected)


class TestInstructionText(unittest.TestCase):
    def test_advance_swaps_both_anchors_and_appends_the_paragraph(self):
        with _env(ON):
            rider = wf.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER)
        base = ADVANCE + rider
        out = ca.phone_casual_advance_instruction(base)
        self.assertNotIn(ca.ADVANCE_LEAD, out)
        self.assertIn(ca.ADVANCE_LEAD_CASUAL, out)
        self.assertNotIn(ca.RIDER_OPEN, out)
        self.assertIn(ca.RIDER_OPEN_CASUAL, out)
        self.assertTrue(out.endswith(ca.CASUAL_ADVANCE_TEXT))
        # Flow rules of the rider and the objective survive byte for byte.
        for kept in ("Do not introduce another topic: " + NEXT_Q,
                     "ask exactly ONE question — never two, never zero",
                     "don't jump ahead to another topic",
                     "Don't promise next steps or dates, wrap up or say goodbye unless told to."):
            self.assertIn(kept, out)

    def test_anchors_occur_exactly_once_in_their_sources(self):
        with _env(ON):
            rider = wf.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER)
        self.assertEqual(rider.count(ca.RIDER_OPEN), 1)
        source = (Path(__file__).resolve().parents[1] / "agent.py").read_text(encoding="utf-8")
        # The lead is written as three adjacent literals in agent.py (advance only).
        self.assertEqual(source.count('"React briefly to one concrete detail from the candidate\'s answer. "\n'
                                      '                    "Then ask one clear question that reaches this '
                                      'authorized objective "'), 1)

    def test_a_missing_anchor_is_skipped_not_forced(self):
        other = "Some composed sibling instruction."
        out = ca.phone_casual_advance_instruction(other)
        self.assertEqual(out, other + ca.CASUAL_ADVANCE_TEXT)
        self.assertIs(ca.phone_casual_advance_instruction(None), None)
        self.assertEqual(ca.phone_casual_question_back_instruction("Q."), "Q." + ca.CASUAL_QUESTION_BACK_TEXT)

    def test_owner_decisions_no_forbidden_list_and_no_length_cap(self):
        for text in (ca.CASUAL_ADVANCE_TEXT, ca.CASUAL_QUESTION_BACK_TEXT, ca.CASUAL_REPAIR_TEXT,
                     ca.ADVANCE_LEAD_CASUAL, ca.RIDER_OPEN_CASUAL):
            low = text.lower()
            for banned in ("never", "forbid", "do not joke", "don't joke", " words before",
                           "at most", "near or far", "distance", "figure", "describe a company",
                           "verdict", "times a call"):
                self.assertNotIn(banned, low, (banned, text))

    def test_no_example_line_the_echo_check_could_trip(self):
        # The model is given no example sentence at all (it words everything).
        for text in (ca.CASUAL_ADVANCE_TEXT, ca.CASUAL_QUESTION_BACK_TEXT, ca.CASUAL_REPAIR_TEXT):
            self.assertNotIn('"', text)


class TestQuestionSentences(unittest.TestCase):
    count = staticmethod(phone.phone_generated_question_act_count)

    def test_only_question_sentences_are_kept(self):
        text = ("Ha, a fat salary hike would cheer anyone up! "
                "So, what's your notice period at the moment?")
        kept = ca.phone_casual_question_sentences(text, self.count)
        self.assertNotIn("salary", kept)
        self.assertIn("notice period", kept)

    def test_a_pay_question_on_a_non_pay_turn_is_still_seen(self):
        text = "Nice, Whitefield. And what salary are you expecting?"
        self.assertIn("salary", ca.phone_casual_question_sentences(text, self.count))
        partial = "Nice, Whitefield. And what salary"
        self.assertIn("salary", ca.phone_casual_question_sentences(partial, self.count))

    def test_the_kept_text_is_made_of_pieces_of_the_input(self):
        for text in ("A. B? C!", "8.5 lakhs is a lot, ha! Is that your CTC?", "", "No end"):
            kept = ca.phone_casual_question_sentences(text, self.count)
            for piece in kept.split():
                self.assertIn(piece, text)


class TestLedger(unittest.TestCase):
    def test_every_other_advance_never_the_first_question(self):
        ledger = ca.PhoneCasualLedger()
        self.assertFalse(ledger.offer("advance", first_question=True))
        decisions = []
        for _ in range(8):
            ledger.observe("I stay in Whitefield.")
            decisions.append(ledger.offer("advance"))
        self.assertEqual(decisions, [True, False] * 4)  # no per-call cap

    def test_question_back_is_free_and_not_counted(self):
        ledger = ca.PhoneCasualLedger()
        self.assertTrue(ledger.offer("advance"))
        self.assertTrue(ledger.offer("question_back"))
        self.assertTrue(ledger.offer("question_back"))
        self.assertFalse(ledger.offer("advance"))
        self.assertTrue(ledger.offer("advance"))
        self.assertFalse(ledger.offer("closing"))

    def test_sticky_triggers_end_the_permission_for_the_call(self):
        cases = [
            ({"text": "Can you make it quick, I'm driving."}, ca.STICKY_UPSET),
            ({"text": "This is a waste of my time."}, ca.STICKY_UPSET),
            ({"text": "I'm not interested.", "withdrawal": "decline"}, ca.STICKY_WITHDRAWAL),
            ({"text": "Call me later.", "callback": True}, ca.STICKY_CALLBACK),
            ({"text": "Hello? Hello?", "presence_kind": "presence"}, ca.STICKY_BAD_LINE),
            ({"text": "You're breaking up.", "presence_kind": "line"}, ca.STICKY_BAD_LINE),
        ]
        for kwargs, reason in cases:
            with self.subTest(kwargs=kwargs):
                ledger = ca.PhoneCasualLedger()
                text = kwargs.pop("text")
                ledger.observe(text, **kwargs)
                self.assertEqual(ledger.sticky, reason)
                for _ in range(3):
                    ledger.observe("Sure, I stay in HSR Layout.")
                    self.assertFalse(ledger.offer("advance"))
                    self.assertFalse(ledger.offer("question_back"))
                self.assertEqual(ledger.last_reason, "sticky_" + reason)

    def test_one_repeat_request_is_normal_the_second_is_a_bad_line(self):
        ledger = ca.PhoneCasualLedger()
        ledger.observe("Sorry, can you repeat?", presence_kind="repeat")
        self.assertIsNone(ledger.sticky)
        self.assertTrue(ledger.offer("advance"))
        ledger.observe("Repeat please.", presence_kind="repeat")
        self.assertEqual(ledger.sticky, ca.STICKY_BAD_LINE)

    def test_a_hardship_blocks_only_its_own_turn(self):
        ledger = ca.PhoneCasualLedger()
        ledger.observe("My father passed away last year, so I took a break.")
        self.assertFalse(ledger.offer("advance"))
        self.assertEqual(ledger.last_reason, "hardship_turn")
        ledger.observe("I handled about eighty calls a day.")
        self.assertTrue(ledger.offer("advance"))

    def test_ordinary_answers_and_playful_asides_are_not_triggers(self):
        for text in ("I stay in Whitefield, a bit of a ride.",
                     "I'll get to that, but have you heard of Scalar?",
                     "Evenings I watch cricket, Messi hitting sixes.",
                     "I'm busy with targets every month, ha.",
                     "My daughter started school, mornings are chaos."):
            with self.subTest(text=text):
                ledger = ca.PhoneCasualLedger()
                ledger.observe(text)
                self.assertIsNone(ledger.sticky)


# ── The pay-word veto on a permitted turn (decision: scope to the question) ──

NON_PAY = "Are you currently living in Bangalore?"
#: (reply, the candidate's turn). Remarks with pay words, questions with pay
#: words, clean lines, a volunteered-pay turn and stream prefixes.
VETO_BANK = [
    ("Ha, a fat salary hike would cheer anyone up! So, which part of the city are you in?", "Yes."),
    ("Whitefield, nice, that's a long commute for any package. Are you living in Bangalore?", "Whitefield."),
    ("Nice. And what salary are you expecting?", "I stay in HSR."),
    ("Nice. What's your current CTC, and are you living in Bangalore?", "Yes."),
    ("Got it. Are you living in Bangalore?", "Yes."),
    ("A salary bump is always welcome! Are you living in Bangalore?", "My salary is 6 LPA."),
    ("Ha, the package question can wait. Which", "I stay in HSR."),
    ("Nice. And what salary", "I stay in HSR."),
    ("Lovely. Tell me your expected CTC.", "Yes."),
    ("", "Yes."),
]


class TestPayWordVeto(unittest.TestCase):
    def reasons(self, speech, candidate, casual):
        kwargs = {"casual_remark": True} if casual else {}
        return (
            phone.phone_generated_reply_rejection_reason(
                speech, NON_PAY, allow_closing=False, candidate_text=candidate, **kwargs),
            phone.phone_streamed_tail_hard_veto(speech, NON_PAY, candidate_text=candidate, **kwargs),
            phone.phone_generated_prefix_authorized(speech, NON_PAY, **kwargs),
        )

    def test_a_remark_may_mention_pay_on_a_permitted_turn_only(self):
        speech = VETO_BANK[0][0]
        today = self.reasons(speech, "Yes.", False)
        self.assertEqual(today[0], "compensation_drift")
        self.assertEqual(today[1], "compensation_drift")
        casual = self.reasons(speech, "Yes.", True)
        self.assertIsNone(casual[0])
        self.assertIsNone(casual[1])

    def test_a_pay_question_on_a_non_pay_turn_is_still_vetoed(self):
        for speech in ("Nice. And what salary are you expecting?", "Nice. And what salary",
                       "Lovely. Tell me your expected CTC."):
            with self.subTest(speech=speech):
                self.assertEqual(self.reasons(speech, "I stay in HSR.", True)[1], "compensation_drift")

    def test_casual_rejects_a_subset_of_what_today_rejects(self):
        for speech, candidate in VETO_BANK:
            today = self.reasons(speech, candidate, False)
            casual = self.reasons(speech, candidate, True)
            with self.subTest(speech=speech):
                if casual[0] is not None:
                    self.assertEqual(casual[0], today[0])
                if casual[1] is not None:
                    self.assertEqual(casual[1], today[1])
                if today[2]:
                    self.assertTrue(casual[2])

    def test_default_keyword_is_byte_for_byte_today(self):
        for speech, candidate in VETO_BANK:
            self.assertEqual(
                phone.phone_streamed_tail_hard_veto(speech, NON_PAY, candidate_text=candidate),
                phone.phone_streamed_tail_hard_veto(speech, NON_PAY, candidate_text=candidate,
                                                    casual_remark=False))

    def test_the_tail_gate_carries_the_permission(self):
        speech = VETO_BANK[0][0]
        plain = phone.PhoneStreamedTailGate("", NON_PAY, candidate_text="Yes.")
        casual = phone.PhoneStreamedTailGate("", NON_PAY, candidate_text="Yes.", casual_remark=True)
        self.assertEqual(plain._veto(speech), "compensation_drift")
        self.assertIsNone(casual._veto(speech))


# ── The S09 guard stands aside for the remark on a permitted turn ──────────

ANSWER = "Yes, I stay in Whitefield, near the tech park."
REMARK = ("Ah, Whitefield is a little far from Koramangala, but if you can work "
          "around that, great. In your last role, which courses or products did you handle?")
OBJECTIVE = "In your last role, which courses or products did you handle?"


class TestGuardStandsAside(unittest.IsolatedAsyncioTestCase):
    def _agent(self):
        from unittest.mock import MagicMock

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions

            async def llm_node(self, chat_ctx, tools, model_settings):
                async def chunks():
                    for i in range(0, len(REMARK), 3):
                        yield REMARK[i:i + 3]
                return chunks()

        agent = phone.phone_agent_class(BaseAgent)(
            "instructions", client=MagicMock(), attempt_id="a", say=MagicMock(),
            native_turns=True, turn_mode=phone.PHONE_TURN_MODE_TOOLLESS,
        )
        agent.authorize_screening()
        agent._turn_policy = "substantive"
        agent.authorize_generation(OBJECTIVE, phase="screening")
        agent._generation_candidate_text = ANSWER
        return agent

    async def _run(self, env, casual_turn):
        from dataclasses import dataclass
        from unittest.mock import MagicMock

        @dataclass
        class Settings:
            tool_choice: str = "auto"
        log = MagicMock()
        clean = {k: v for k, v in os.environ.items() if not k.startswith("PHONE_")}
        with patch.dict(os.environ, {**clean, **env}, clear=True), \
                patch.object(phone, "phone_generative_objective_guard_enabled", return_value=False), \
                patch.object(phone, "_log", log):
            agent = self._agent()
            if casual_turn:
                agent._m036_casual_turn = True
            chunks = [c async for c in agent.llm_node(None, [], Settings())]
        self.categories = [c.kwargs.get("error_category") for c in log.info.call_args_list
                           if c.kwargs.get("error_type") in ("phone_warm_output", "phone_casual_acks")]
        return "".join(c if isinstance(c, str) else "" for c in chunks)

    async def test_today_the_remark_is_cut(self):
        out = await self._run(OFF, casual_turn=False)
        self.assertNotEqual(out, REMARK)
        self.assertIn("ack_unsupported_dropped", self.categories)

    async def test_a_permitted_turn_keeps_the_remark_whole(self):
        out = await self._run(ON, casual_turn=True)
        self.assertEqual(out, REMARK)
        self.assertIn("guard_stood_aside", self.categories)
        self.assertNotIn("ack_unsupported_dropped", self.categories)

    async def test_a_turn_not_permitted_is_guarded_as_today(self):
        self.assertEqual(await self._run(ON, casual_turn=False), await self._run(OFF, casual_turn=False))

    async def test_the_attribute_means_nothing_with_the_child_off(self):
        self.assertEqual(await self._run(OFF, casual_turn=True), await self._run(OFF, casual_turn=False))
        master_off = {**ON, "PHONE_M036_BUNDLE": "off"}
        s09_off = {**ON, "PHONE_WARM_FACTUAL_REPLIES": "off"}
        for env in (master_off, s09_off):
            with self.subTest(env=env):
                self.assertEqual(await self._run(env, casual_turn=True),
                                 await self._run(env, casual_turn=False))

    async def test_a_closing_generation_is_never_casual(self):
        agent_env = ON
        clean = {k: v for k, v in os.environ.items() if not k.startswith("PHONE_")}
        with patch.dict(os.environ, {**clean, **agent_env}, clear=True):
            agent = self._agent()
            agent._m036_casual_turn = True
            self.assertTrue(agent._m036_casual_remark_active())
            agent.authorize_generation(OBJECTIVE, allow_closing=True, phase="closing")
            self.assertFalse(agent._m036_casual_remark_active())


# ── Through the REAL native coordinator (S12 virtual clock, no provider) ────

from tests import m036_early_answer_harness as h  # noqa: E402

S25 = ca.FLAG
BUNDLE_S25_OFF = {**h.ON, S25: "off"}
BUNDLE_S25_ON = {**h.ON, S25: "on"}


def _script(overrides=None):
    overrides = overrides or {}
    return [overrides.get(q, h.PLAIN[q]) for q in h.PLAN]


class _Calls(h.EarlyAnswerFlow):
    def run_call(self, profile, script, **kwargs):
        async def scenario(clock):
            return await self.call(clock, None, script=script, **kwargs)
        return self.run_virtual(scenario, {**h.CONFIG, **profile})

    @staticmethod
    def casual(result, text=ca.CASUAL_ADVANCE_TEXT):
        return [i for i, t in enumerate(result["trace"]) if any(text.strip() in x for x in t["instructions"])]

    @staticmethod
    def notes(result):
        return [dict(log[1]).get("error_category") for log in result["logs"]
                if dict(log[1]).get("error_type") == "phone_casual_acks"]

    @staticmethod
    def without_casual(result):
        """The trace with the S25 text taken back out of each instruction."""
        out = []
        for turn in result["trace"]:
            instructions = []
            question_back = ca.CASUAL_QUESTION_BACK_TEXT.strip() in turn["instructions"]
            for text in turn["instructions"]:
                if text in (ca.CASUAL_QUESTION_BACK_TEXT.strip(), ca.CASUAL_REPAIR_TEXT.strip()):
                    continue  # the separate question-back permission message
                if question_back:
                    # Follow-up Fix 2: the permitted question back's scoped lead.
                    text = text.replace(ca.QUESTION_BACK_LEAD_CASUAL, ca.QUESTION_BACK_LEAD_ANCHOR)
                    text = text.replace(ca.GATE_QUESTION_LEAD_CASUAL, ca.GATE_QUESTION_LEAD_ANCHOR)
                if ca.CASUAL_ADVANCE_TEXT in text:
                    text = text.replace(ca.CASUAL_ADVANCE_TEXT, "")
                    text = text.replace(ca.ADVANCE_LEAD_CASUAL, ca.ADVANCE_LEAD)
                    text = text.replace(ca.RIDER_OPEN_CASUAL, ca.RIDER_OPEN)
                instructions.append(text)
            out.append({**turn, "instructions": instructions})
        return out


class TestCoordinator(_Calls):
    def test_child_off_master_off_and_s09_off_add_nothing(self):
        script = _script()
        for profile in (BUNDLE_S25_OFF, {**BUNDLE_S25_ON, "PHONE_M036_BUNDLE": "off"},
                        {**BUNDLE_S25_ON, "PHONE_WARM_FACTUAL_REPLIES": "off"}):
            with self.subTest(profile={k: profile[k] for k in ("PHONE_M036_BUNDLE",
                                                               "PHONE_WARM_FACTUAL_REPLIES", S25)}):
                result = self.run_call(profile, script)
                self.assertEqual(self.casual(result), [])
                self.assertEqual(self.notes(result), [])
        s09_off = {**BUNDLE_S25_ON, "PHONE_WARM_FACTUAL_REPLIES": "off"}
        self.assertEqual(self.run_call(s09_off, script),
                         self.run_call({**s09_off, S25: "off"}, script))

    def test_every_other_advance_and_the_flow_is_unchanged(self):
        script = _script()
        off = self.run_call(BUNDLE_S25_OFF, script)
        on = self.run_call(BUNDLE_S25_ON, script)
        turns = self.casual(on)
        self.assertGreaterEqual(len(turns), 4)
        self.assertNotIn(0, [t - 1 for t in turns if t - 1 in turns], turns)  # never two in a row
        self.assertTrue(all(b - a >= 2 for a, b in zip(turns, turns[1:])), turns)
        # The flow is byte-identical: commits, delivered lines, objectives, and
        # every instruction once the S25 text is taken back out.
        self.assertEqual(on["commits"], off["commits"])
        self.assertEqual(self.without_casual(on), off["trace"])
        for key in ("committed", "commits", "questions"):
            if key in off:
                self.assertEqual(on[key], off[key], key)
        self.assertIn("permitted_advance", self.notes(on))
        self.assertIn("declined_alternate_turn", self.notes(on))

    def test_an_upset_or_hurried_candidate_ends_the_permission(self):
        script = _script({h.Q3: "About three hours and a hundred calls a day. Honestly this is a waste of my time."})
        on = self.run_call(BUNDLE_S25_ON, script)
        hurried = script.index(h.PLAIN[h.Q4]) - 1  # the turn that carried the hurry
        self.assertTrue(all(t < hurried for t in self.casual(on)), self.casual(on))
        self.assertIn("declined_sticky_upset_or_hurry", self.notes(on))
        off = self.run_call(BUNDLE_S25_OFF, script)
        self.assertEqual(on["commits"], off["commits"])

    def test_a_stated_hardship_turn_gets_no_permission(self):
        hard = "I stay in Koramangala, I moved back home after my father passed away last year."
        script = _script({h.Q9: hard})
        on = self.run_call(BUNDLE_S25_ON, script)
        index = script.index(hard)
        self.assertNotIn(index, self.casual(on))
        self.assertIn("declined_hardship_turn", self.notes(on))

    def test_a_question_back_gets_the_relaxed_answer_then_the_same_question(self):
        script = _script()
        at = script.index(h.PLAIN[h.Q6])
        script.insert(at, "Before that, have you heard of Scalar?")
        on = self.run_call(BUNDLE_S25_ON, script)
        back = self.casual(on, ca.CASUAL_QUESTION_BACK_TEXT)
        self.assertEqual(back, [at])
        self.assertIn("permitted_question_back", self.notes(on))
        off = self.run_call(BUNDLE_S25_OFF, script)
        self.assertEqual(on["commits"], off["commits"])
        self.assertEqual(self.without_casual(on), off["trace"])

    def test_the_permission_survives_the_background_commit_of_its_own_turn(self):
        script = _script()
        seen = {}
        before = {i: (lambda agent, i=i: seen.__setitem__(i, getattr(agent, "_m036_casual_turn", None)))
                  for i in range(1, len(script))}
        on = self.run_call(BUNDLE_S25_ON, script, before=before)
        permitted = self.casual(on)
        self.assertTrue(permitted)
        for turn in permitted:
            if turn + 1 in seen:
                # Read just before the NEXT turn: the commit's re-authorization
                # of the same owed question (on_advance) did not drop it.
                self.assertIs(seen[turn + 1], True, turn)
        others = [i for i in range(len(script) - 1) if i not in permitted and i + 1 in seen]
        self.assertTrue(all(seen[i + 1] is False for i in others), seen)


class TestRequestsUnchangedWithTheChildOn(unittest.TestCase):
    """Verdict item 2: S25 has no cached-prefix text, so the call prompt (the
    prefix of every request, closing and goodbye included) and the
    per-question instruction are byte-identical with the child ON."""

    def test_call_prompt_and_per_question_instruction(self):
        import agent as agent_mod
        state = h.plan_state()
        question = state.questions[2]
        outs = {}
        for name, env in (("off", OFF), ("on", ON)):
            with _env(env):
                outs[name] = (agent_mod._phone_instructions_text(state),
                              agent_mod.phone_question_instructions(question, "Sales Program Advisor", True),
                              wf.phone_warm_turn_style_rider(phone.PHONE_TURN_STYLE_RIDER),
                              phone.phone_fallback_reply(question, "Yes.", cursor_index=2))
        self.assertEqual(outs["on"], outs["off"])

if __name__ == "__main__":
    unittest.main()
