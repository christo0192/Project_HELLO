"""M061 (PHONE_CANDIDATE_QNA_HOLD): hold the screening while the candidate
asks questions. Synthetic lines only; no provider anywhere.

* Pure readers: go-ahead, "still have questions", information-asking
  statements, the HOLD turn kinds (the owner's call shapes), the state holder,
  the instruction texts and the flag reader.
* The real native coordinator (virtual clock, in-memory fakes): a run of
  candidate questions on one pending question with the switch ON (answered,
  held, the question asked again only after a go-ahead, then credited once)
  and the same run with the switch OFF (today's caps, no HOLD line at all).
"""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch

import phone_candidate_qna_hold as h
from tests.test_m036_demo_call_missed_answers import PROD
from tests.test_m036_doubt_part_ask import _S26Call

ON = {**PROD, h.FLAG: "on"}
OFF = {**PROD, h.FLAG: "off"}


class TestFlag(unittest.TestCase):
    def test_needs_master_and_child(self):
        for env, expected in (
            ({"PHONE_M036_BUNDLE": "on", h.FLAG: "on"}, True),
            ({"PHONE_M036_BUNDLE": "on", h.FLAG: " ON "}, True),
            ({"PHONE_M036_BUNDLE": "off", h.FLAG: "on"}, False),
            ({"PHONE_M036_BUNDLE": "on", h.FLAG: "off"}, False),
            ({"PHONE_M036_BUNDLE": "on"}, False),
        ):
            with patch.dict(os.environ, env, clear=False):
                if h.FLAG not in env:
                    os.environ.pop(h.FLAG, None)
                self.assertEqual(h.enabled(), expected, env)


class TestReaders(unittest.TestCase):
    #: The owner's call (names removed), turn by turn.
    QUESTIONS = (
        "May I know about the company name?",
        "Before that, I would like to know more about the company.",
        "What is the company headcount?",
        "I would like to know about the role a bit more in detail before I.",
        "Sorry, uh, is it work from home?",
        "So. Okay, okay. And what what would be the work timing?",
        "okay, and what would be the work timing?",
        "Tell me about the company.",
    )
    GO_AHEADS = (
        "Okay.", "okay", "yes", "Yeah.", "Sure.", "No.", "Nope.", "Nothing else.", "That's all.", "I'm good.",
        "Go ahead.", "Okay, you can continue.", "Can you continue?", "No, I don't have any more questions.",
        "I don't have any questions.", "yeah sure go ahead", "ha ji", "theek hai", "proceed", "you can ask",
    )
    MORE = (
        "No, I haven't finished my questions.", "wait, I have more questions", "I have one doubt.",
        "kuch puchna hai", "Can I ask you something?", "I still have a few questions.",
    )
    OTHER = (
        "I have used Salesforce and Zendesk.", "Yes, I have used Freshdesk for tickets.",
        "No, I haven't finished my graduation.", "No, stop calling me.", "Okay, call me later.",
        "not interested",
    )

    def test_questions(self):
        for text in self.QUESTIONS:
            self.assertEqual(h.hold_turn_kind(text), h.QUESTION, text)
            self.assertTrue(h.candidate_question(text), text)

    def test_go_aheads(self):
        for text in self.GO_AHEADS:
            self.assertEqual(h.hold_turn_kind(text), h.GO_AHEAD, text)
            self.assertFalse(h.candidate_question(text), text)

    def test_still_have_questions(self):
        for text in self.MORE:
            self.assertEqual(h.hold_turn_kind(text), h.MORE, text)
            self.assertTrue(h.still_have_questions(text), text)

    def test_other(self):
        for text in self.OTHER:
            self.assertEqual(h.hold_turn_kind(text), h.OTHER, text)
            self.assertFalse(h.go_ahead(text), text)

    def test_go_ahead_plus_question_is_a_question(self):
        self.assertEqual(h.hold_turn_kind("Okay, and what would be the work timing?"), h.QUESTION)

    def test_still_have_with_a_question(self):
        text = "uh No, I haven't finished my all questions. So do the company provide cab or any other allowances?"
        self.assertTrue(h.still_have_questions(text))
        self.assertTrue(h.carries_question(text))
        self.assertEqual(h.hold_turn_kind(text), h.QUESTION)
        self.assertTrue(h.carries_question("Wait, I have one more question, what's the salary?"))
        self.assertFalse(h.carries_question("Can I ask you something?"))

    def test_not_still_have(self):
        for text in ("I don't have any more questions.", "No more questions.", "I have used Salesforce."):
            self.assertFalse(h.still_have_questions(text), text)

    def test_fillers(self):
        for text in ("Umm.", "hmm", "uh"):
            self.assertEqual(h.hold_turn_kind(text), h.FILLER, text)
            self.assertFalse(h.go_ahead(text), text)

    def test_route_hint(self):
        self.assertEqual(h.hold_turn_kind("Is the shift fixed", route="candidate_question"), h.QUESTION)
        self.assertEqual(h.hold_turn_kind("I'll come to that, first", question_back="deferral"), h.QUESTION)

    def test_clear_interest_yes(self):
        self.assertTrue(h.clear_interest_yes("yes I'm interested, go ahead"))
        self.assertFalse(h.clear_interest_yes("okay go ahead"))
        self.assertFalse(h.clear_interest_yes("not interested"))


class TestState(unittest.TestCase):
    def test_streak_and_hold(self):
        s = h.HoldState()
        self.assertEqual(s.note_question("q1", 1), 1)
        self.assertEqual(s.note_question("q1", 1), 1, "a continuation fragment is not counted twice")
        self.assertEqual(s.note_question("q1", 2), 2)
        s.enter("q1")
        self.assertTrue(s.holding("q1"))
        self.assertFalse(s.holding("q2"))
        self.assertEqual(s.round(), 2)
        s.exit()
        self.assertFalse(s.in_hold)
        self.assertEqual(s.count("q1"), 0, "R6: the streak resets after a go-ahead")
        self.assertEqual(s.note_question("q1", 3), 1)

    def test_other_breaks_the_streak(self):
        s = h.HoldState()
        s.note_question("q1", 1)
        s.note_other("q1")
        self.assertEqual(s.note_question("q1", 2), 1)


class TestTexts(unittest.TestCase):
    def test_check_and_invitation_carry_a_question(self):
        for line in (h.CHECK_LINE, h.INVITATION_LINE, h.INTEREST_CHECK_LINE):
            self.assertTrue(line.endswith("?"), line)
        self.assertTrue(h.CHECK_LINE.endswith("carry on with my questions?"))

    def test_hold_instruction_names_the_fixed_check_and_no_question(self):
        self.assertIn(h.CHECK_LINE, h.HOLD_ANSWER_INSTRUCTION)
        self.assertIn("Do NOT ask any screening question", h.HOLD_ANSWER_INSTRUCTION)
        self.assertIn("don't have that detail", h.HOLD_ANSWER_INSTRUCTION)
        self.assertIn(h.INVITATION_LINE, h.HOLD_INVITATION_INSTRUCTION)
        self.assertIn(h.CHECK_LINE, h.HOLD_CHECK_AGAIN_INSTRUCTION)
        self.assertIn("IN FULL", h.HOLD_RESUME_LEAD)

    def test_interest_hold_instruction_keeps_the_rules(self):
        import phone_interest

        for opener in (phone_interest.COLD, phone_interest.WARM, phone_interest.REACTIVATION):
            base = phone_interest.opener_texts(opener).answer_instruction
            text = h.interest_hold_instruction(base)
            self.assertNotIn("Then ask once more", text, opener)
            self.assertIn(h.INTEREST_CHECK_LINE, text, opener)
            self.assertIn("you are Christy", text, opener)
            self.assertIn("Never invent", text, opener)
            self.assertIn(base.split("Do not ask anything else.")[1].strip()[:60], text, opener)
        self.assertIn(phone_interest.SOURCE_NEUTRAL_RULE.strip()[:30],
                      h.interest_resume_instruction("Would you be interested?"))
        self.assertIn(h.INVITATION_LINE, h.interest_invitation_instruction())

    def test_flag_off_texts_are_not_in_pinned_prompts(self):
        import agent
        import phone_interest

        self.assertNotIn(h.CHECK_LINE, phone_interest.INTEREST_ANSWER_INSTRUCTION)
        self.assertNotIn(h.CHECK_LINE, agent.phone_question_instructions.__doc__ or "")


# ── the real coordinator ────────────────────────────────────────────────

PLAN = (
    ("crm", "Which CRM tools have you used for handling tickets and calls?", True),
    ("esc", "Tell me about a specific customer issue or escalation you handled.", False),
    ("sheets", "How comfortable are you using Google Sheets or Excel?", False),
)
SCRIPT = (
    ("crm", "Sorry, uh, is it work from home?"),                       # R1
    ("crm", "And what would be the work timing?"),                      # R2: HOLD
    ("crm", "Does the company provide a cab?"),                         # R3a
    ("crm", "No, I haven't finished my questions."),                    # R3b
    ("crm", "Is there any night shift allowance?"),                     # R3a
    ("crm", "Okay."),                                                   # R3c: go-ahead
    ("crm", "I have used Salesforce and Zendesk for tickets and calls."),
    ("esc", "A customer was charged twice and I got the refund done the same day."),
    ("sheets", "I use Excel every day for reports and pivot tables."),
)


class _HoldCall(_S26Call):
    PLAN = PLAN


def _categories(hooks):
    return [
        call.kwargs.get("error_category")
        for call in hooks["log"].info.call_args_list
        if call.kwargs.get("error_type") == h.LOG_TYPE
    ]


class TestHoldThroughTheCoordinator(_HoldCall):
    def test_switch_on_holds_and_credits_once(self):
        out = self.run_call(ON, SCRIPT)
        trace = out["trace"]
        self.assertEqual(out["keys"], ["crm", "esc", "sheets"], "every question committed once, in order")
        # R1: today's turn, the question asked again in the same reply.
        self.assertIn(PLAN[0][1], trace[0]["instructions"])
        self.assertNotIn(h.HOLD_ANSWER_INSTRUCTION, trace[0]["instructions"])
        for index in (1, 2, 4):  # HOLD answers: the check, never the question
            self.assertIn(h.HOLD_ANSWER_INSTRUCTION, trace[index]["instructions"], index)
            self.assertNotIn("Authorized objective", trace[index]["instructions"], index)
            self.assertEqual(trace[index]["fallback"], h.CHECK_LINE, index)
        self.assertIn(h.HOLD_INVITATION_INSTRUCTION, trace[3]["instructions"])
        self.assertEqual(trace[3]["fallback"], h.INVITATION_LINE)
        # R3c: the go-ahead asks the pending question again, in full.
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[5]["instructions"])
        self.assertIn(PLAN[0][1], trace[5]["instructions"])
        for index in range(6):
            self.assertNotIn("crm", trace[index]["keys"], "nothing committed during the questions (%d)" % index)
        self.assertEqual(out["outcomes"].get("crm"), out["rows"]["crm"]["disposition"])
        self.assertNotEqual(out["rows"]["crm"].get("disposition"), "asked_unanswered")

    def test_switch_off_has_no_hold_line(self):
        out = self.run_call(OFF, SCRIPT)
        for step in out["trace"]:
            self.assertNotIn(h.HOLD_ANSWER_INSTRUCTION, step["instructions"])
            self.assertNotIn(h.HOLD_INVITATION_INSTRUCTION, step["instructions"])
            self.assertNotIn(h.CHECK_LINE, str(step["fallback"]))


if __name__ == "__main__":
    unittest.main()
