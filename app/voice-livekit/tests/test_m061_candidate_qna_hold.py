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

import phone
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


class TestHoldReplyRepair(unittest.TestCase):
    """Finding 5: the HOLD reply is spoken as answer sentences + the fixed check."""

    def test_tacked_on_question_is_cut(self):
        self.assertEqual(
            h.repair_hold_reply("The timing is nine to six. Now, which CRM tools have you used?"),
            "The timing is nine to six. " + h.CHECK_LINE)
        self.assertEqual(h.repair_hold_reply("Tell me which CRM tools you used."), h.CHECK_LINE)

    def test_missing_check_is_appended_and_own_check_replaced(self):
        self.assertEqual(h.repair_hold_reply("I don't have that detail."), "I don't have that detail. " + h.CHECK_LINE)
        self.assertEqual(h.repair_hold_reply("Sure! So, anything else you want to know?"), "Sure! " + h.CHECK_LINE)
        good = "Yes, it is work from home. " + h.CHECK_LINE
        self.assertEqual(h.repair_hold_reply(good), good)

    def test_nothing_speakable(self):
        self.assertIsNone(h.repair_hold_reply("  "))


CUT_SCRIPT = (
    ("crm", "Is it work from home?", False),                 # R1
    ("crm", "What would be the work timing?", True),         # R2: HOLD; this reply is cut
    ("crm", "okay okay", True),                              # over the cut reply: not a go-ahead
    ("crm", "Do you give a cab?", False),                    # a new question over a cut reply
    ("crm", "Okay.", False),                                 # go-ahead after a played check
    ("crm", "I have used Salesforce and Zendesk for tickets and calls."),
)


class TestInterruptedHoldReply(_HoldCall):
    """Finding 3: a barge-in over a HOLD reply is read by the HOLD readers."""

    async def cut_call(self, clock, script):
        import asyncio

        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []
            for row in script:
                owed, text = row[0], row[1]
                cut = len(row) > 2 and row[2]
                context = await self.turn(hooks, text)
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "text": text, "keys": list(client.committed_keys),
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "fallback": snapshot.get("fallback"),
                })
                line = snapshot.get("fallback") or ""
                if cut:
                    line = " ".join(line.split()[:2]) + " -"  # only the start played (the check not yet heard)
                self.deliver(hooks, line)
                if cut:
                    hooks["reply_handle"][0].interrupted = True
                    hooks["assistant_delivery_complete"].clear()
                await agent._on_reply_delivered(bool(cut), hooks["speech_sequence"][0])
                await asyncio.sleep(.8)
            await asyncio.sleep(.8)
            return {"trace": trace, "keys": list(client.committed_keys),
                    "rows": {r["question_key"]: r for r in client.boundaries}, "log": _categories(hooks)}
        finally:
            await self.close(hooks)

    def test_barge_in_over_a_hold_reply(self):
        out = self.run_virtual(lambda clock: self.cut_call(clock, CUT_SCRIPT), ON)
        trace = out["trace"]
        self.assertIn(h.HOLD_ANSWER_INSTRUCTION, trace[1]["instructions"])
        # (a) "okay okay" over the cut HOLD reply: the check again, still HOLD.
        self.assertIn(h.HOLD_CHECK_AGAIN_INSTRUCTION, trace[2]["instructions"])
        self.assertNotIn("Authorized objective", trace[2]["instructions"])
        self.assertEqual(trace[2]["fallback"], h.CHECK_LINE)
        # (b) a new question over a cut HOLD reply: answered, still HOLD.
        self.assertIn(h.HOLD_ANSWER_INSTRUCTION, trace[3]["instructions"])
        self.assertEqual(trace[3]["fallback"], h.CHECK_LINE)
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[4]["instructions"])
        for index in range(5):
            self.assertNotIn("crm", trace[index]["keys"], "nothing credited during HOLD (%d)" % index)
        self.assertEqual(out["keys"], ["crm"])
        turns = str(out["rows"]["crm"]["turns"])
        for words in ("okay okay", "cab", "work timing", "work from home"):
            self.assertNotIn(words, turns, "HOLD words are never carried to the row")
        self.assertEqual(out["rows"]["crm"]["disposition"], "asked_answered")


class TestSilencePromptInHold(_HoldCall):
    """Simulator scenario h: "Are you still there?" during HOLD, then the
    go-ahead: the real answer after the fresh ask is credited once."""

    ANSWER = "I have used Salesforce and Zendesk for tickets and calls."

    async def h_call(self, clock):
        import asyncio

        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []

            async def step(text):
                context = await self.turn(hooks, text)
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "text": text, "keys": list(client.committed_keys),
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "fallback": snapshot.get("fallback"),
                })
                self.deliver(hooks, snapshot.get("fallback") or "")
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.8)

            await step("Is it work from home?")
            await step("What would be the work timing?")  # HOLD; the check line played
            hooks["agent_listening"].set()
            for _ in range(400):
                await asyncio.sleep(.1)
                if phone.PHONE_SILENCE_PROMPT_TEXT in session.spoken:
                    break
            prompted = phone.PHONE_SILENCE_PROMPT_TEXT in session.spoken
            await asyncio.sleep(1.0)
            await step("Okay okay. Okay, go ahead.")
            await step(self.ANSWER)
            await asyncio.sleep(.8)
            return {"trace": trace, "keys": list(client.committed_keys), "prompted": prompted,
                    "rows": {r["question_key"]: r for r in client.boundaries}}
        finally:
            await self.close(hooks)

    def test_answer_after_presence_prompt_and_go_ahead_is_credited(self):
        import phone

        out = self.run_virtual(self.h_call, ON)
        trace = out["trace"]
        self.assertTrue(out["prompted"])
        self.assertIn(h.HOLD_ANSWER_INSTRUCTION, trace[1]["instructions"])
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[2]["instructions"])
        self.assertEqual(out["keys"], ["crm"])
        self.assertEqual(out["rows"]["crm"]["disposition"], "asked_answered")
        self.assertIn("escalation", trace[3]["instructions"], "the call moves on to the next question")


class TestRound3Readers(unittest.TestCase):
    """Adversarial review round 3: findings 1, 2, 3, 4, 5, 7 (pure parts)."""

    def test_replies_to_the_check_line_are_go_aheads(self):
        for text in ("Okay no problem", "Yes, okay, no problem", "Haan boliye", "Yes you can go", "Ji puchiye",
                     "Aage badhiye", "Yeah fine go", "Okay bas", "yes", "no", "Sure, carry on"):
            with self.subTest(text=text):
                self.assertEqual(h.hold_turn_kind(text), h.GO_AHEAD)
        self.assertTrue(h.affirmation_only("I'm okay with that"))
        self.assertFalse(h.affirmation_only("Thirty days notice"))

    def test_refusals_are_never_questions(self):
        for text in ("Not interested. Why are you calling me?", "Not interested, which company is this?",
                     "Who is this? You have the wrong number."):
            with self.subTest(text=text):
                self.assertTrue(h.refusal(text))
                self.assertFalse(h.candidate_question(text))
                self.assertFalse(h.still_have_questions(text))
                self.assertEqual(h.hold_turn_kind(text), h.OTHER)
        self.assertFalse(h.refusal("What are the shift timings?"))

    def test_answers_that_mention_queries_are_not_still_have(self):
        for text in ("When customers have some doubts about the product, I explain it",
                     "I got a lot of queries daily and I resolve them on Freshdesk"):
            with self.subTest(text=text):
                self.assertFalse(h.still_have_questions(text))
        for text in ("I have a few more questions", "Wait, I have one more question", "Can I ask you something?"):
            with self.subTest(text=text):
                self.assertTrue(h.still_have_questions(text))

    def test_repair_keeps_the_answer_words(self):
        reply = "That\u2019s a good question. The shift is 9 a.m. to 6 p.m. and pay is 3.5 LPA."
        self.assertEqual(h.repair_hold_reply(reply), reply + " " + h.CHECK_LINE)

    def test_repair_keeps_statements_after_a_question(self):
        self.assertEqual(h.repair_hold_reply("Good question, is it the timing you mean? It is 9 to 6."),
                         "It is 9 to 6. " + h.CHECK_LINE)

    def test_counted_words_are_never_evicted_first(self):
        heard = [{"exchange": 1, "counts": True}] + [{"exchange": i, "counts": False} for i in range(2, 7)]
        h.evict_heard(heard, 4)
        self.assertEqual([e["exchange"] for e in heard], [1, 4, 5, 6])


class TestRound3ThroughTheCoordinator(_HoldCall):
    """Round 3 findings 1, 2 and 6 at the coordinator."""

    cut_call = TestInterruptedHoldReply.cut_call
    OPEN = (("crm", "Is it work from home?", False), ("crm", "What would be the work timing?", False))

    def run_rows(self, rows):
        return self.run_virtual(lambda clock: self.cut_call(clock, self.OPEN + tuple(rows)), ON)

    def test_okay_with_that_is_a_go_ahead_not_an_answer(self):
        out = self.run_rows([("crm", "I'm okay with that"), ("crm", "I have used Salesforce and Zendesk.")])
        trace = out["trace"]
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[2]["instructions"])
        self.assertNotIn("crm", trace[2]["keys"])
        self.assertEqual(out["rows"]["crm"]["disposition"], "asked_answered")
        self.assertNotIn("okay with that", str(out["rows"]["crm"]["turns"]))

    def test_refusal_in_hold_is_not_a_hold_round(self):
        out = self.run_rows([("crm", "Not interested, which company is this?")])
        self.assertNotIn(h.HOLD_ANSWER_INSTRUCTION, out["trace"][2]["instructions"])
        self.assertNotIn(h.HOLD_CHECK_AGAIN_INSTRUCTION, out["trace"][2]["instructions"])

    def test_second_cut_go_ahead_is_taken(self):
        self.OPEN = (self.OPEN[0], ("crm", "What would be the work timing?", True))
        out = self.run_rows([("crm", "Okay.", True), ("crm", "Okay.", False)])
        trace = out["trace"]
        self.assertIn(h.HOLD_CHECK_AGAIN_INSTRUCTION, trace[2]["instructions"])
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[3]["instructions"])

    def test_question_plus_answer_in_hold_is_credited(self):
        mixed = "Is there a cab facility? I have used Salesforce and Zendesk for tickets and calls every day."
        out = self.run_rows([("crm", mixed)])
        self.assertNotIn(h.HOLD_ANSWER_INSTRUCTION, out["trace"][2]["instructions"])
        self.assertEqual(out["rows"]["crm"]["disposition"], "asked_answered")

    def test_fillers_get_one_check_again_then_no_reply(self):
        out = self.run_rows([("crm", "Hmm."), ("crm", "Hmm."), ("crm", "Okay.")])
        trace = out["trace"]
        self.assertIn(h.HOLD_CHECK_AGAIN_INSTRUCTION, trace[2]["instructions"])
        self.assertEqual(trace[3]["instructions"], "")
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[4]["instructions"])


# Round 6 (live call 2026-12-25, shape only, invented words): spoken answers
# with rhetorical tag questions were counted as candidate questions.
TAG_ANSWER_A = (
    "Sure, so this was at my last job in a broadband support team where I handled mostly chat and some "
    "calls every shift. One of our older customers was having trouble with his monthly plan, right? So he "
    "could only open a few channels and he had already called twice before he reached me, and he was quite "
    "upset about it. I listened to the whole story first, then I checked his account on the billing screen "
    "and saw that an old discount code had blocked the upgrade. I explained that to him in simple words, I "
    "raised a ticket with the billing team, I followed up with them the same afternoon and I called him back "
    "myself to confirm that everything was working again before I closed the case."
)
TAG_ANSWER_B = (
    "Yeah, so on the result side, I closed that ticket in under two days because once I understood what "
    "exactly was blocking him, I went to the back office team, found out what kind of fault it was and what "
    "the real fix was that I could offer him, like to really solve the problem, right? How could he move to "
    "the bigger plan and still keep his discount? That was the question I had to answer for him. In the end "
    "he got the bigger plan at the old price, he gave us a full five star rating on the survey, and my team "
    "lead shared the case in our weekly meeting as a good example of owning an issue from start to finish, "
    "so I was really happy with how it ended for him and for the team as well."
)


# Round 7 (PR #700 review): the reader goes by the SHAPE OF THE TURN.
#: Indian-English questions in statement order: every one is a question.
STATEMENT_ORDER_QUESTIONS = (
    "I have to relocate?", "I need to come to office daily?", "I can join from Monday?", "We get week offs?",
    "We will get PF and insurance or not?", "I will get the offer letter by when?",
    "I am from Pune so the job is in Pune or Mumbai?", "I have a two year old kid so the shift is day or night?",
    "My current salary is twenty thousand so what will be the hike?",
    "Sir I wanted to know, the company is MNC or startup?",
    "So basically what I wanted to understand is whether I will be getting the cab or not?",
    "Actually I am staying in Thane so office location is where exactly?", "His name?",
    "The manager, what's his name?", "He will tell me the salary?", "She will call me?",
)
#: Other real questions that must keep counting.
REAL_QUESTIONS = (
    "What are the shift timings?", "Is it work from home or office?", "Work from home or office?",
    "And the salary?", "Okay, what would be the work timing?", "Can I work from home?", "Do you provide a cab?",
    "The salary is fixed, right?", "Salary kitni hai?", "Kya ye work from home hai?",
    "So my question is, what is the location?", "Will they provide a laptop?", "What would be my working hours?",
    "Is it okay if I join next month?", "I wanted to ask, what are the timings?", "Where is the office?",
    "How many rounds are there?", "When is the joining date?", "Who will be my manager?",
    "Is there a cab facility? I have used Salesforce and Zendesk.", "I would like to know more about the company.",
)
#: Rhetorical tails said inside (or at the end of) a long spoken answer.
RHETORICAL_TAILS = (
    "It was a really tough case, wasn't it?", "That depends on the customer, doesn't it?",
    "The customer was angry, isn't?", "The customer was angry, samjhe?", "The process was simple, kya bolu?",
    "So what did I do?", "And what happened next?", "Now what to do?", "Kya karein?", "What else?",
    "What can I say?", "How do I put it?", "Can you imagine?", "Do you know what I mean?", "Isn't that the job?",
    "Who would not be upset in that case?", "We had this tool, what is it called, Freshdesk?",
    "The salary was low there, right?", "Night shifts were tough there, you know?", "The office was far, na?",
)
LONG_ANSWER = (
    "{lead} at my last company I handled billing support for broadband customers for about two years, and one "
    "afternoon a customer called because his plan upgrade had failed three times in one week. {mid} I listened to "
    "the whole story first, checked the account on the billing screen and found an old discount code blocking the "
    "upgrade. I raised it with the billing team, followed up the same evening and called him back to confirm it "
    "worked. {end}"
)
LONG_LEADS = ("I mean,", "Sure, so", "Yeah, so")


def long_answer(lead, mid="", end="It worked out well in the end."):
    return " ".join(LONG_ANSWER.format(lead=lead, mid=mid, end=end).split())


class TestRound7TurnShape(unittest.TestCase):
    """Round 7: short turns with a "?" ask; a long first-person answer does
    not, whatever its "?" tails, unless it ENDS by asking the bot."""

    def ask(self, text):
        return h.candidate_question(text, phone.candidate_turn_route(text))

    def test_statement_order_questions_count(self):
        for text in STATEMENT_ORDER_QUESTIONS:
            self.assertTrue(self.ask(text), text)
            self.assertEqual(h.hold_turn_kind(text, phone.candidate_turn_route(text)), h.QUESTION, text)

    def test_real_questions_still_count(self):
        for text in REAL_QUESTIONS:
            self.assertTrue(self.ask(text), text)

    def test_rhetorical_tails_in_a_long_answer_do_not_count(self):
        for lead in LONG_LEADS:
            for tail in RHETORICAL_TAILS:
                for text in (long_answer(lead, mid=tail), long_answer(lead, end=tail)):
                    self.assertGreaterEqual(len(text.split()), 60)
                    self.assertFalse(self.ask(text), text)
                    self.assertNotEqual(h.turn_shape(text), h.SHAPE_ASKS, text)
        for text in (TAG_ANSWER_A, TAG_ANSWER_B):
            self.assertFalse(self.ask(text))

    def test_a_long_answer_that_ends_asking_the_bot_counts(self):
        for lead in LONG_LEADS:
            for end in ("And what are the shift timings for this role?", "Do you provide a cab for night shifts?"):
                text = long_answer(lead, end=end)
                self.assertTrue(self.ask(text), text)

    def test_short_uncertain_answer_stem(self):
        self.assertEqual(h.short_answer_stem("Around thirty days?"), "Around thirty days")
        self.assertEqual(h.short_answer_stem("Thirty days, right?"), "Thirty days")
        self.assertIsNone(h.short_answer_stem("What is the notice period?"))
        self.assertIsNone(h.short_answer_stem("Do you provide a cab?"))
        self.assertIsNone(h.short_answer_stem("Thirty days."))
        self.assertIsNone(h.short_answer_stem(TAG_ANSWER_A))
        # Round 8 (finding 1): a value or a confirming tag, no request word.
        self.assertEqual(h.short_answer_stem("Six LPA?"), "Six LPA")
        self.assertIsNone(h.short_answer_stem("Immediate joiner?"))
        self.assertIsNone(h.short_answer_stem("Two years bond?"))
        self.assertIsNone(h.short_answer_stem("Six LPA is the budget?"))

    def test_move_on_after_the_check_is_a_go_ahead(self):
        for text in ("No, you can you can move on.", "No, you can move on.", "No, carry on.", "No, go ahead.",
                     "Nothing else, continue."):
            self.assertEqual(h.hold_turn_kind(text), h.GO_AHEAD, text)
        self.assertNotEqual(h.hold_turn_kind("No, stop calling me."), h.GO_AHEAD)

    def test_the_shared_reader_is_unchanged(self):
        import phone_doubt_ask

        self.assertTrue(phone_doubt_ask.real_question(TAG_ANSWER_A))  # its other callers keep today's reading


class TestRound6ThroughTheCoordinator(_HoldCall):
    """Round 6 at the coordinator: two tagged answers in a row never enter
    HOLD; "No, you can you can move on." after the check resumes."""

    cut_call = TestInterruptedHoldReply.cut_call
    OPEN = TestRound3ThroughTheCoordinator.OPEN

    def run_turns(self, rows):
        return self.run_virtual(lambda clock: self.cut_call(clock, tuple(rows)), ON)

    def test_two_tagged_answers_do_not_enter_hold(self):
        out = self.run_turns([
            ("crm", "I have used Salesforce and Zendesk for tickets and calls every day.", False),
            ("esc", TAG_ANSWER_A, False),
            ("sheets", TAG_ANSWER_B, False),
        ])
        self.assertNotIn("enter", out["log"])
        for step in out["trace"]:
            self.assertNotIn(h.HOLD_ANSWER_INSTRUCTION, step["instructions"])
            self.assertNotEqual(step["fallback"], h.CHECK_LINE)
        self.assertIn("esc", out["trace"][1]["keys"])  # the tagged answer is credited as today

    def test_move_on_after_the_check_asks_the_held_question_again(self):
        out = self.run_turns(self.OPEN + (("crm", "No, you can you can move on.", False),))
        trace = out["trace"]
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[2]["instructions"])
        self.assertNotIn("crm", trace[2]["keys"])
        self.assertIn("exit_go_ahead", out["log"])


class TestRound7ThroughTheCoordinator(_HoldCall):
    """Round 7 at the coordinator."""

    cut_call = TestInterruptedHoldReply.cut_call

    def run_turns(self, rows):
        return self.run_virtual(lambda clock: self.cut_call(clock, tuple(rows)), ON)

    def test_two_statement_order_questions_enter_hold(self):
        out = self.run_turns([("crm", "I need to come to office daily?", False),
                              ("crm", "We will get PF and insurance or not?", False)])
        self.assertIn("enter", out["log"])
        self.assertEqual(out["trace"][1]["fallback"], h.CHECK_LINE)

    def test_short_statement_order_question_in_hold_is_a_round(self):
        out = self.run_turns(TestRound3ThroughTheCoordinator.OPEN + (("crm", "We get week offs?", False),))
        self.assertIn("round", out["log"])
        self.assertNotIn("exit_go_ahead", out["log"])
        self.assertIn(h.HOLD_ANSWER_INSTRUCTION, out["trace"][2]["instructions"])

    def test_two_long_answers_with_rhetorical_tails_never_enter_hold(self):
        for first, second in (
            (long_answer("Sure, so", mid="So what did I do?"),
             long_answer("Yeah, so", mid="What else?", end="It was a tough case, wasn't it?")),
            (long_answer("I mean,", end="Can you imagine?"), long_answer("Yeah, so", mid="Kya karein?")),
            # The PR #700 review's construction (round 6 entered HOLD on it).
            (TAG_ANSWER_A.replace("with his monthly plan, right?", "with his monthly plan. So what did I do?"),
             TAG_ANSWER_B.replace(
                 "like to really solve the problem, right? How could he move to the bigger plan and still keep his "
                 "discount?", "like to really solve the problem. What else? It was a tough case, wasn't it?")),
        ):
            with self.subTest(first=first[:30]):
                out = self.run_turns([
                    ("crm", "I have used Salesforce and Zendesk for tickets and calls every day.", False),
                    ("esc", first, False), ("sheets", second, False)])
                self.assertNotIn("enter", out["log"])
                self.assertIn("esc", out["trace"][1]["keys"])  # credited as today
                for step in out["trace"]:
                    self.assertNotEqual(step["fallback"], h.CHECK_LINE)


class TestRound7AnsweredSide(_HoldCall):
    """Round 7 findings 3 and 4 with templated questions (the pending
    question's own answer reader)."""

    from tests import m036_early_answer_harness as _eh

    PLAN = (("notice", _eh.Q8_OPEN, True), ("ctc", _eh.Q6, True), ("crm", PLAN[0][1], True))
    cut_call = TestInterruptedHoldReply.cut_call

    def run_turns(self, rows):
        return self.run_virtual(lambda clock: self.cut_call(clock, tuple(rows)), ON)

    def test_short_uncertain_answers_never_enter_hold(self):
        # The pending question's reader accepts them without the "?": never
        # the 2nd question in a row. What the normal flow then does with them
        # is today's behaviour, identical with the switch off (only "Thirty
        # days notice?" is credited there; the others are asked again).
        # Round 8: "Immediate joiner?" carries no value: a question now (in
        # TestRound8StemCredit).
        for answer in ("Around thirty days?", "Thirty days notice?", "Thirty days, right?"):
            with self.subTest(answer=answer):
                on = self.run_turns([("notice", "Is it work from home?", False), ("notice", answer, False)])
                off = self.run_virtual(lambda clock: self.cut_call(
                    clock, (("notice", "Is it work from home?", False), ("notice", answer, False))), OFF)
                self.assertNotIn("enter", on["log"], answer)
                self.assertNotEqual(on["trace"][1]["fallback"], h.CHECK_LINE, answer)
                self.assertEqual(on["trace"][1]["keys"], off["trace"][1]["keys"], answer)

    def test_need_or_ability_beside_a_question_is_not_an_answer(self):
        open_rows = (("crm", "Is it work from home?", False), ("crm", "What would be the work timing?", False))
        for text in ("Which CRM do you use? I can learn any tool.",
                     "Is there a cab? I need the cab for night shifts."):
            with self.subTest(text=text):
                out = self.run_virtual(lambda clock: TestInterruptedHoldReply.cut_call(
                    self, clock, (("notice", "Thirty days.", False), ("ctc", "Four LPA.", False))
                    + open_rows + (("crm", text, False),)), ON)
                self.assertIn("round", out["log"], text)
                self.assertNotIn("crm", out["trace"][-1]["keys"], text)


# ── round 8 ─────────────────────────────────────────────────────────────

from tests import m036_early_answer_harness as _eh8  # noqa: E402

#: Finding 1: short "?" turns that ask about the job, each with the
#: templated question it was wrongly credited against in round 7.
STEM_QUESTIONS = (
    ("notice", _eh8.Q8_OPEN, ("Immediate joining required?", "Notice period buyout?", "Immediate joiner?")),
    ("shift", _eh8.Q4, ("Relocation allowance?", "Night shift also?", "Office in Pune only?")),
    ("tenure", _eh8.Q5, ("Fixed salary?", "Two years bond?")),
    ("ectc", _eh8.Q7, ("Negotiable?", "Fixed or variable?")),
    ("location", _eh8.Q9, ("Pune only?",)),
)
#: Finding 2: short confirmations of a reported job fact.
REPORTED_CONFIRMATIONS = (
    "You told me the shift is night, is it rotational?", "HR said it is hybrid, is that correct?",
    "My friend told me there is a cab facility, is that true?", "The recruiter said the salary is fixed, is it?",
)
#: Finding 3: closers about the conversation, last in a one-sentence answer.
CONVERSATION_CLOSERS = (
    "did I answer your question?", "what do you think?", "is that fine for you?", "are you getting me?",
    "does that answer your question?", "you know how customers are?", "would you not agree?",
    "do you want me to explain more?", "is that what you were looking for?", "can you hear me?",
)
RUN_ON_ESC = ("Yeah so one customer was very angry because his plan was blocked after three failed payments so I "
              "listened fully and checked the account and found the old discount code and raised it with billing "
              "and called him back the same evening, ")
RUN_ON_SHEETS = ("So for sheets I use Excel every day for my reports and I make pivot tables and lookups for the "
                 "whole team and I also keep the daily call tracker in Google Sheets updated for my lead before "
                 "every evening huddle, ")
RUN_ON_CRM = ("Sure so at my last job I used Zendesk every single day for tickets and calls and I also logged every "
              "callback in the CRM so my lead could see the full history of each customer before the next shift "
              "started, ")
#: Long answers that end by asking about this job (finding 3 / 4).
JOB_TOPIC_ENDS = (
    "What is the salary for this role?", "Is there a cab facility?", "How many rounds are there?",
    "Who will be my manager?", "Do I have to relocate?", "Will the team be in the same office?",
    "And the interview, it will be online?", "The team lead, what is his name?",
    "You said the shift is night, is it rotational?",
)


class TestRound8Readers(unittest.TestCase):
    """Round 8 findings 1-4 at the readers."""

    def ask(self, text):
        return h.candidate_question(text, phone.candidate_turn_route(text))

    def test_job_questions_have_no_answer_stem(self):
        import phone_question_slots

        for _key, question, phrases in STEM_QUESTIONS:
            for text in phrases:
                self.assertIsNone(h.short_answer_stem(text), text)
                self.assertTrue(self.ask(text), text)
        # Value-bearing uncertain answers keep a stem the reader reads FULL.
        for question, text in ((_eh8.Q8_OPEN, "Around thirty days?"), (_eh8.Q8_OPEN, "Thirty days notice?"),
                               (_eh8.Q8_OPEN, "Thirty days, right?"), (_eh8.Q6, "Six LPA?")):
            stem = h.short_answer_stem(text)
            self.assertIsNotNone(stem, text)
            self.assertEqual(phone_question_slots.plain_answer(question, [stem]), phone_question_slots.PLAIN_FULL, text)

    def test_reported_confirmations_count_in_a_short_turn(self):
        for text in REPORTED_CONFIRMATIONS:
            self.assertLessEqual(len(text.split()), h.SHORT_TURN_WORDS, text)
            self.assertTrue(self.ask(text), text)
            self.assertEqual(h.hold_turn_kind(text, phone.candidate_turn_route(text)), h.QUESTION, text)

    def test_reported_questions_inside_a_long_answer_do_not_count(self):
        for tail in ("The customer asked me, what is your plan?", "He was like, why is my bill so high?",
                     "Then he told me, what is the refund status?"):
            for lead in LONG_LEADS:
                text = long_answer(lead, mid=tail)
                self.assertFalse(self.ask(text), text)

    def test_run_on_answers_ending_in_a_conversation_closer_are_answers(self):
        for body in (RUN_ON_ESC, RUN_ON_SHEETS, RUN_ON_CRM):
            for closer in CONVERSATION_CLOSERS:
                text = body + closer
                self.assertTrue(40 <= len(text.split()) <= 60, text)
                self.assertEqual(text.count("?"), 1)
                self.assertEqual(h.turn_shape(text), h.SHAPE_ANSWER, text)
                self.assertFalse(self.ask(text), text)
                self.assertNotEqual(h.hold_turn_kind(text, phone.candidate_turn_route(text)), h.QUESTION, text)
                self.assertGreaterEqual(len(h.answer_rest(text).split()), h.ANSWER_REST_WORDS, text)

    def test_long_answers_ending_in_a_job_question_count(self):
        for lead in LONG_LEADS:
            for end in JOB_TOPIC_ENDS:
                text = long_answer(lead, end=end)
                self.assertTrue(self.ask(text), text)
        for end in JOB_TOPIC_ENDS[:5] + ("do you know how many rounds are there in the interview?",
                                         "can I give the interview online?"):
            self.assertTrue(self.ask(RUN_ON_CRM + end[0].lower() + end[1:]), end)  # one sentence, not a closer

    def test_a_short_trailing_statement_keeps_the_question(self):
        for trail in ("My current package is six lakhs.", "I live in Thane.",
                      "Because I have small kids at home and I need to plan for it."):
            text = long_answer("Sure, so", end="What are the shift timings for this role? " + trail)
            self.assertTrue(self.ask(text), text)

    def test_finding_four(self):
        self.assertIsNone(h._Q_PAST_RE.search("Is there a cab facility"))  # noqa: SLF001
        self.assertIsNone(h._Q_PAST_RE.search("How many rounds are there"))  # noqa: SLF001
        for word in ("manager", "team", "relocate"):
            self.assertIsNotNone(h._Q_ROLE_TOPIC_RE.search(word), word)  # noqa: SLF001
        text = "Will I get a cab? I live in Thane."
        self.assertLessEqual(len(text.split()), h.SHORT_TURN_WORDS)
        self.assertEqual(h.turn_shape(text), h.SHAPE_ASKS)
        self.assertTrue(self.ask(text))

    TAGGED = (
        "I solved it in two days, you know? The customer was happy.",
        "I handled it end to end, okay?", "We closed it the same day, isn't it?", "I worked on Zendesk, na?",
        "Mera notice period thirty days hai, haina?", "I have used Zendesk and Freshdesk for two years?",
        "So I asked him, what is your account number? He told me.",
        "When it comes to that, I closed the ticket in a day, right?",
        "How can he upgrade and get that benefit?", "Right?", "No?", "Is that okay?",
        "What I did was I called the customer back the same day.",
        "Like when a ticket stays open too long, what is the next step I can take for the customer, right?",
    )

    def test_tagged_answers_are_not_questions(self):
        # The round-6 TAGGED table, inside a long answer (round 7 reads by
        # the shape of the turn: on its own a SHORT tagged turn asks, and only
        # the pending question's reader can credit it, as in TestRound8StemCredit).
        for text in (TAG_ANSWER_A, TAG_ANSWER_B):
            self.assertFalse(self.ask(text))
            self.assertNotEqual(h.hold_turn_kind(text), h.QUESTION)
        for tagged in self.TAGGED:
            for lead in LONG_LEADS:
                for text in (long_answer(lead, mid=tagged), long_answer(lead, end=tagged)):
                    self.assertFalse(self.ask(text), text)
                    self.assertNotEqual(h.hold_turn_kind(text), h.QUESTION, text)
        for text in ("We closed it the same day, isn't it?", "Right?", "No?", "Is that okay?",
                     "What I did was I called the customer back the same day."):
            self.assertFalse(h.candidate_question(text), text)  # the reader alone, as in round 6


class TestRound8StemCredit(_HoldCall):
    """Round 8 finding 1 at the coordinator, each phrase against the templated
    question it was wrongly credited against."""

    cut_call = TestInterruptedHoldReply.cut_call

    def test_job_questions_are_questions_never_answers(self):
        for key, question, phrases in STEM_QUESTIONS:
            for text in phrases:
                with self.subTest(text=text):
                    self.PLAN = ((key, question, True), ("crm", PLAN[0][1], True))
                    out = self.run_virtual(lambda clock: self.cut_call(clock, (
                        (key, text, False), (key, "What would be the work timing?", False), (key, text, False),
                    )), ON)
                    self.assertIn(question, out["trace"][0]["instructions"], text)  # it is pending
                    self.assertEqual(out["log"][:1], ["enter"], text)  # the phrase was the 1st question
                    self.assertEqual(out["trace"][1]["fallback"], h.CHECK_LINE, text)
                    self.assertIn("round", out["log"], text)  # in HOLD: a round
                    self.assertNotIn("exit_other", out["log"], text)
                    for step in out["trace"]:
                        self.assertNotIn(key, step["keys"], text)  # never credited


class TestRound8ThroughTheCoordinator(_HoldCall):
    """Round 8 findings 2 and 3 at the coordinator."""

    cut_call = TestInterruptedHoldReply.cut_call

    def run_turns(self, rows):
        return self.run_virtual(lambda clock: self.cut_call(clock, tuple(rows)), ON)

    def test_three_reported_confirmations_enter_hold(self):
        out = self.run_turns([("crm", text, False) for text in REPORTED_CONFIRMATIONS[:3]])
        self.assertEqual(out["log"][:2], ["enter", "round"])
        self.assertEqual(out["trace"][1]["fallback"], h.CHECK_LINE)
        self.assertNotIn("crm", out["keys"])

    def test_two_run_on_answers_with_closers_never_enter_hold(self):
        closers = CONVERSATION_CLOSERS
        for first, second in zip(closers[0::2], closers[1::2]):
            with self.subTest(first=first):
                out = self.run_turns([
                    ("crm", "I have used Salesforce and Zendesk for tickets and calls every day.", False),
                    ("esc", RUN_ON_ESC + first, False), ("sheets", RUN_ON_SHEETS + second, False)])
                self.assertNotIn("enter", out["log"])
                self.assertIn("esc", out["trace"][1]["keys"])  # credited
                self.assertIn("sheets", out["trace"][2]["keys"])
                for step in out["trace"]:
                    self.assertNotEqual(step["fallback"], h.CHECK_LINE)

    def test_run_on_answer_in_hold_ends_hold_and_is_credited(self):
        out = self.run_turns(TestRound3ThroughTheCoordinator.OPEN + (("crm", RUN_ON_CRM + "did I answer your question?",
                                                                       False),))
        self.assertIn("exit_other", out["log"])
        self.assertIn("crm", out["trace"][2]["keys"])

    def test_one_sentence_answer_ending_in_a_job_question_is_credited(self):
        # It asks (the reader), and its lead-in is an answer (round 8): S23's
        # mixed case, credited as today and never the 2nd question in a row.
        text = RUN_ON_CRM + "is there a cab facility?"
        self.assertTrue(h.candidate_question(text))
        out = self.run_turns([("crm", "Is it work from home?", False), ("crm", text, False)])
        self.assertNotIn("enter", out["log"])
        self.assertIn("crm", out["trace"][1]["keys"])
        out = self.run_turns(TestRound3ThroughTheCoordinator.OPEN + (("crm", text, False),))
        self.assertIn("exit_other", out["log"])
        self.assertIn("crm", out["trace"][2]["keys"])


class TestRound4CallbackInHold(_HoldCall):
    """Round 4 (g1): a callback request in HOLD goes to today's callback route,
    and the time reply belongs to the callback exchange, never to HOLD."""

    cut_call = TestInterruptedHoldReply.cut_call
    OPEN = TestRound3ThroughTheCoordinator.OPEN
    run_rows = TestRound3ThroughTheCoordinator.run_rows

    def test_callback_request_and_time_reply_leave_hold(self):
        out = self.run_rows([("crm", "Okay, can you call me in the evening?"),
                             ("crm", "Today around six pm works.")])
        trace = out["trace"]
        for index in (2, 3):
            for line in (h.HOLD_ANSWER_INSTRUCTION, h.HOLD_CHECK_AGAIN_INSTRUCTION,
                         h.HOLD_INVITATION_INSTRUCTION, h.HOLD_RESUME_LEAD.strip()[:40]):
                self.assertNotIn(line, trace[index]["instructions"], index)
        self.assertIn("exit_callback", out["log"])
        self.assertNotIn("exit_go_ahead", out["log"])


class TestRound3InterestRefusal(unittest.IsolatedAsyncioTestCase):
    """Round 3 finding 2: in the interest check a refusal that also asks
    something is read by today's reader / judge, inside HOLD too."""

    async def asyncSetUp(self):
        from tests import test_m036_interest_check as ic

        self.ic = ic
        case = ic._Interest("run")
        self.case = case
        env = patch.dict(os.environ, {**ic.ON, h.FLAG: "on"})
        env.start()
        self.addCleanup(env.stop)
        await case.asyncSetUp()
        for cleanup in getattr(case, "_cleanups", ())[::-1]:
            self.addCleanup(cleanup[0], *cleanup[1], **cleanup[2])

    async def test_refusal_outside_and_inside_hold(self):
        from tests import gate_replay as gr
        import phone_interest as pi

        refusal = "Not interested, which company is this?"
        q1, q2 = "What is the salary for this role?", "Is it work from home?"
        answers = {refusal: gr.judge_json("not_interested", "Not interested"),
                   q1: gr.judge_json("question", q1), q2: gr.judge_json("question", q2)}
        c, _, _ = await self.case.coordinator(answers)
        injected, _ = await self.case._turn(c, refusal)
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)
        self.assertNotIn("carry on with my questions", injected)

        c, _, _ = await self.case.coordinator(answers)
        await self.case._turn(c, q1)
        injected, _ = await self.case._turn(c, q2)
        self.assertIn("carry on with my questions", injected)  # HOLD
        injected, _ = await self.case._turn(c, refusal)
        self.assertIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, injected)


class TestBackchannelStartedOverTheReply(_HoldCall):
    """Scenario h: "Okay okay." that STARTED while the HOLD reply played is a
    backchannel (the check again) even though the reply then played to the end
    uninterrupted; a later plain go-ahead is taken."""

    async def h_call(self, clock):
        import asyncio
        import sys
        import time
        import types

        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []

            async def step(text, started=None):
                context = types.SimpleNamespace(items=[])
                message = types.SimpleNamespace(
                    text_content=text,
                    **({"metrics": {"started_speaking_at": started}} if started is not None else {}))
                try:
                    await hooks["on_native_turn"](text, message, context)
                except sys.modules["livekit.agents"].StopResponse:
                    pass
                await asyncio.sleep(.05)
                fallback = agent._endpointing_reply_snapshot.get("fallback") or ""
                trace.append("\n".join(str(i.get("content")) for i in context.items))
                self.deliver(hooks, fallback)
                await asyncio.sleep(1.0)  # the reply plays
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.5)

            await step("Is it work from home?")
            await step("What would be the work timing?")  # HOLD
            if self.COALESCED:
                # Real-model h: the "Okay okay." fragment is merged into a
                # go-ahead said long after the reply ended; the anchor is the
                # first fragment's start, inside the reply.
                await asyncio.sleep(5.0)
                await step("Okay okay. Okay, go ahead.", started=time.time() - 20.0)
            else:
                await step("Okay okay.", started=time.time() - 1.0)  # began while the reply played
                await step("Okay.", started=time.time())
            return {"trace": trace, "keys": list(client.committed_keys), "log": _categories(hooks)}
        finally:
            await self.close(hooks)

    COALESCED = False

    def test_coalesced_go_ahead_after_the_reply_is_taken(self):
        self.COALESCED = True
        out = self.run_virtual(self.h_call, ON)
        trace = out["trace"]
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], trace[2])
        self.assertNotIn(h.HOLD_CHECK_AGAIN_INSTRUCTION, trace[2])
        self.assertIn("exit_go_ahead", out["log"])


class TestRound5GoAheadOverTheCheckLine(_HoldCall):
    """Round 5: only speech begun during the ANSWER part of a fully played
    HOLD reply is a silent backchannel; a go-ahead begun over the check
    line's last words, or with the playout times missing, is taken."""

    ANSWER = ("I don't have that detail either, I'm afraid, the hiring team can go "
              "through the work location and the shift pattern with you. ")

    async def go_call(self, clock, *, reply_s, begun_after_start_s, anchor=True):
        import asyncio
        import sys
        import types

        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []

            async def turn(text, started=None):
                context = types.SimpleNamespace(items=[])
                message = types.SimpleNamespace(
                    text_content=text,
                    **({"metrics": {"started_speaking_at": started}} if started is not None else {}))
                try:
                    await hooks["on_native_turn"](text, message, context)
                except sys.modules["livekit.agents"].StopResponse:
                    pass
                await asyncio.sleep(.05)
                trace.append("\n".join(str(i.get("content")) for i in context.items))
                return agent._endpointing_reply_snapshot.get("fallback") or ""

            async def play(line, seconds):
                self.deliver(hooks, line)
                start = clock.wall()  # the coordinator's own clock
                hooks["latest_assistant_anchor"][0] = int(round(start * 1000)) if anchor else None
                await asyncio.sleep(seconds)
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                return start

            await play(await turn("Is it work from home?"), 1.0)
            await turn("What would be the work timing?")  # HOLD
            start = await play(self.ANSWER + h.CHECK_LINE, reply_s)
            await asyncio.sleep(.5)
            await turn("Yes yes, go ahead.", started=start + begun_after_start_s)
            return {"trace": trace, "log": _categories(hooks), "keys": list(client.committed_keys)}
        finally:
            await self.close(hooks)

    def test_go_ahead_over_the_check_lines_last_words_is_taken(self):
        out = self.run_virtual(lambda c: self.go_call(c, reply_s=10.0, begun_after_start_s=9.5), ON)
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], out["trace"][2])
        self.assertIn("exit_go_ahead", out["log"])
        self.assertNotIn("backchannel_ignored", out["log"])

    def test_backchannel_early_in_a_long_reply_is_ignored_silently(self):
        out = self.run_virtual(lambda c: self.go_call(c, reply_s=14.7, begun_after_start_s=0.8), ON)
        self.assertEqual(out["trace"][2], "")
        self.assertIn("backchannel_ignored", out["log"])
        self.assertNotIn("exit_go_ahead", out["log"])

    def test_missing_playout_times_take_the_go_ahead(self):
        out = self.run_virtual(
            lambda c: self.go_call(c, reply_s=14.7, begun_after_start_s=0.8, anchor=False), ON)
        self.assertIn(h.HOLD_RESUME_LEAD.strip()[:40], out["trace"][2])
        self.assertIn("exit_go_ahead", out["log"])


class TestHoldReplyThroughLlmNode(unittest.IsolatedAsyncioTestCase):
    """Finding 5 at the real llm_node: the armed HOLD reply is repaired before speech."""

    MODEL = "The timing is nine to six. Now, which CRM tools have you used?"

    def _agent(self, calls, model_text):
        import types
        from unittest.mock import AsyncMock

        import phone

        from tests import test_m036_g_rig_regress as rig

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions
                self.chat_ctx = types.SimpleNamespace(items=[])

            async def llm_node(self, chat_ctx, tools, model_settings):
                calls.append(chat_ctx)
                yield model_text

        agent = phone.phone_agent_class(BaseAgent)(
            "sys", client=rig.overlap.fixtures.FakeEventClient(),
            attempt_id=rig.overlap.fixtures._ATTEMPT_ID, say=AsyncMock(),
            on_user_turn=lambda *a, **k: None, native_turns=True)
        agent._screening_authorized = True
        agent._turn_policy = "clarification"
        agent.authorize_generation(None, phase="candidate_qna_hold")
        return agent, rig._ctx(h.HOLD_ANSWER_INSTRUCTION)

    async def reply(self, agent, ctx):
        import types

        out = []
        async for chunk in agent.llm_node(ctx, [], types.SimpleNamespace(tool_choice=None)):
            out.append(chunk if isinstance(chunk, str) else "")
        return "".join(out).strip()

    async def test_armed_reply_loses_the_screening_question(self):
        calls = []
        agent, ctx = self._agent(calls, self.MODEL)
        agent._m061_hold_reply = {"line": h.CHECK_LINE, "fixed": False}
        text = await self.reply(agent, ctx)
        self.assertNotIn("CRM", text)
        self.assertTrue(text.endswith(h.CHECK_LINE), text)
        self.assertIn("nine to six", text)
        self.assertIsNone(agent._m061_hold_reply)  # used once

    async def test_unarmed_reply_is_untouched(self):
        calls = []
        agent, ctx = self._agent(calls, self.MODEL)
        text = await self.reply(agent, ctx)
        self.assertNotIn(h.CHECK_LINE, text)


if __name__ == "__main__":
    unittest.main()
