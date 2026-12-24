"""M061: the owner's call shape replayed through the REAL phone coordinator.

Black-box check written from the M061 brief (R1-R10), not from the
implementation. The whole-call harness of ``test_m036_demo_call_whole_call``
(S12 virtual clock, in-memory fakes, no providers) drives a short invented
plan; each case asserts only what is observable from outside:

* which screening question the turn's instruction / fallback carries;
* whether a question row was committed, and with which disposition;
* whether a hold turn's instruction / fallback carries the screening question
  (it must not) and asks whether the candidate has anything else (it must);
* the answer re-ask counter of the pending question (candidate questions
  never count, R4).

Invented role and synthetic lines only (the call's shapes, never its words or
any real name). Flag ON = the deployed PROD profile plus
``PHONE_CANDIDATE_QNA_HOLD=on``; flag OFF = the same profile with it off,
pinned to whatever main does today (R10).
"""
from __future__ import annotations

import asyncio
import functools
import json
import os
import re
import unittest
from unittest.mock import patch

from tests import test_m036_demo_call_whole_call as whole
from tests.test_m036_demo_call_missed_answers import PROD
from tests.test_phone_gate import _FakeSpeech, _QnaEventClient, _default_state, _make_native_coordinator, _qna_window
import agent as agent_mod
import phone

# ── Harness guesses (one place each; a one-line fix if CORE differs) ────────

#: The env switch (agreed name in the brief; do not rename).
HOLD_FLAG = "PHONE_CANDIDATE_QNA_HOLD"
#: Flag ON / OFF over the deployed profile. Explicit both ways so that CORE
#: adding the child to ``CHILD_NAMES`` (which PROD turns all "on") cannot
#: flip the OFF arm.
ON = {**PROD, HOLD_FLAG: "on"}
OFF = {**PROD, HOLD_FLAG: "off"}

#: The hold check is ONE fixed sentence (coordinator, after the challenger's
#: review). GUESS: straight or curly apostrophe; matched in the turn's
#: instruction or fallback.
CHECK_LINE = "Anything else you'd like to ask, or are you okay for me to carry on with my questions?"
HOLD_CHECK = re.compile(re.escape(CHECK_LINE).replace("you'd", "you['\u2019]d"), re.I)
#: GUESS: the R3b invitation ("Of course, go ahead.").
INVITATION = re.compile(r"go ahead", re.I)


def _turn_text(step) -> str:
    """Everything the bot was given for one turn: instruction + fallback."""
    return "\n".join(str(part or "") for part in (step["instructions"], step["fallback"]))


def _is_hold_turn(step, pending_text) -> bool:
    """GUESS: a hold turn carries the check and never the pending question.
    The pending question's text must be absent from BOTH the instruction and
    the spoken fallback (R2: the reply must not contain it). If CORE's hold
    instruction quotes the question as "do not ask ..." this helper is the
    one place to relax (fallback only)."""
    text = _turn_text(step)
    return bool(HOLD_CHECK.search(text)) and pending_text not in text


# ── The invented plan (customer-support role; not the call's company) ─────

Q1 = "Which CRM tools have you used for handling tickets and calls?"
Q2 = "What's a specific customer issue or escalation you handled, and how did you resolve it?"
Q3 = "How comfortable are you using Google Sheets or Excel for your daily reporting?"
PLAN = (("q1", Q1, True), ("q2", Q2, True), ("q3", Q3, True))
TEXT = {key: text for key, text, _ in PLAN}

A1 = "I have used Freshdesk and Zendesk for tickets, and Exotel for the calls."
A2 = ("A customer was charged twice, I raised it with billing, kept him updated, "
      "and the refund went through the next day.")
A3 = "Very comfortable, I use Excel every day for my reports and pivots."

#: The owner's call, turns 4 to 6 (synthetic paraphrases of the shapes).
CQ_HEADCOUNT = "What is the company headcount?"
CQ_ROLE_DETAIL = "I would like to know about the role a bit more in detail."
CQ_WFH = "Sorry, is it work from home?"
THREE_IN_A_ROW = (CQ_HEADCOUNT, CQ_ROLE_DETAIL, CQ_WFH)
TEN_IN_A_ROW = (
    CQ_HEADCOUNT, "Where is the office located?", "Sorry, is it work from home?",
    "What are the working days?", "Is there any night shift?", "How big is the team?",
    "Who would I report to?", "Is there any training in the first month?",
    "Are there any incentives?", "How many rounds are there after this?",
)
GO_AHEAD = "Okay, go ahead."


class _ReplayCall(whole._WholeCall):
    """The whole-call harness on the invented plan, with per-turn state."""

    QUESTIONS = tuple((key, text) for key, text, _ in PLAN)

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": mandatory, "hint": None}
            for key, text, mandatory in PLAN
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                  **self.COORDINATOR_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(
                turn_mode="toolless", state=state, qna_close_window=_qna_window({})[0],
                client=_QnaEventClient(), **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(state.cursor).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    async def replay(self, clock, script):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []
            for text in script:
                context = await self.turn(hooks, text)
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "text": text,
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "fallback": snapshot.get("fallback"),
                    "objective": snapshot.get("objective"),
                    "keys": list(client.committed_keys),
                    "outcomes": [row["disposition"] for row in client.boundaries],
                    "answer_reasks": dict(agent._answer_reask_counts),
                })
                if not context.items:
                    # A suppressed turn (a bare filler): the bot says nothing,
                    # so nothing is delivered (the whole-call harness always
                    # delivers the snapshot; that would invent a bot line).
                    await asyncio.sleep(.8)
                    continue
                self.deliver(hooks, snapshot.get("fallback") or "")
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.8)
            await asyncio.sleep(.8)
            return {
                "trace": trace, "keys": list(client.committed_keys),
                "outcomes": [row["disposition"] for row in client.boundaries],
                "rows": {row["question_key"]: row for row in client.boundaries},
                "answer_reasks": dict(agent._answer_reask_counts),
                "hold_logs": [
                    dict(call.kwargs) for call in
                    hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                    if "qna_hold" in str(call.kwargs.get("error_type", ""))
                    or "qna_hold" in str(call.kwargs.get("error_category", ""))
                ],
            }
        finally:
            await self.close(hooks)

    def run_call(self, profile, script):
        out = self.run_virtual(lambda clock: self.replay(clock, script), profile)
        if os.environ.get("M061_DUMP"):
            print("\n" + json.dumps({
                "trace": [{k: (v if k != "instructions" else v[:300]) for k, v in step.items()}
                          for step in out["trace"]],
                "keys": out["keys"], "outcomes": out["outcomes"],
                "answer_reasks": out["answer_reasks"], "hold_logs": out["hold_logs"],
            }, indent=1, default=str))
        return out

    # ── observation helpers ────────────────────────────────────────────

    def explain(self, out, index=None):
        steps = out["trace"] if index is None else [out["trace"][index]]
        return json.dumps([
            {"text": s["text"], "keys": s["keys"], "fallback": s["fallback"],
             "instructions": s["instructions"][:400]} for s in steps
        ], indent=1, default=str)

    def assert_owed(self, out, index, key):
        """After turn ``index`` the plan question ``key`` is owed: no earlier
        commit of it, and the turn's ask (instruction or fallback) carries it."""
        step = out["trace"][index]
        self.assertNotIn(key, step["keys"], key + " must not be committed yet\n" + self.explain(out, index))
        self.assertIn(TEXT[key], _turn_text(step), key + " must be asked\n" + self.explain(out, index))

    def assert_hold(self, out, index, pending_key):
        step = out["trace"][index]
        self.assertNotIn(pending_key, step["keys"],
                         pending_key + " committed during hold\n" + self.explain(out, index))
        self.assertTrue(_is_hold_turn(step, TEXT[pending_key]),
                        "turn %d should be a hold turn (check, no %s)\n%s"
                        % (index, pending_key, self.explain(out, index)))
        for other, text in TEXT.items():
            if other != pending_key:
                self.assertNotIn(text, _turn_text(step), "a hold turn never moves on to " + other)

    def assert_credited(self, out, key):
        rows = out["rows"]
        self.assertIn(key, rows, key + " never committed\n" + self.explain(out))
        self.assertEqual(rows[key]["disposition"], "asked_answered", self.explain(out))

    def assert_no_answer_reask_spent(self, out, index, key):
        self.assertEqual(out["trace"][index]["answer_reasks"].get(key, 0), 0,
                         "candidate questions never count toward " + key + "'s re-ask cap (R4)")


class TestFlagOnOwnerCall(_ReplayCall):
    def test_case1_one_question_is_answer_and_return(self):
        """R1: one candidate question -> answered and q1 asked again in the
        same reply; no hold; then the answer is credited and q2 is owed."""
        out = self.run_call(ON, (CQ_HEADCOUNT, A1, A2, A3))
        self.assert_owed(out, 0, "q1")
        self.assertFalse(_is_hold_turn(out["trace"][0], Q1), self.explain(out, 0))
        self.assert_no_answer_reask_spent(out, 0, "q1")
        self.assertEqual(out["trace"][1]["keys"][:1], ["q1"], self.explain(out, 1))
        self.assert_owed(out, 1, "q2")
        self.assert_credited(out, "q1")

    def test_case2_three_in_a_row_hold_then_go_ahead(self):
        """R2/R3c/R4: from the second question in a row, hold; q1 still
        owed after all three; go-ahead -> q1 again in full; answer credited."""
        script = THREE_IN_A_ROW + (GO_AHEAD, A1, A2, A3)
        out = self.run_call(ON, script)
        self.assert_owed(out, 0, "q1")  # R1: answer and return
        self.assert_hold(out, 1, "q1")
        self.assert_hold(out, 2, "q1")
        for index in range(3):
            self.assertEqual(out["trace"][index]["keys"], [], "q1 never filed during the questions")
            self.assert_no_answer_reask_spent(out, index, "q1")
        # Go-ahead: q1 asked again in full, still nothing committed.
        self.assert_owed(out, 3, "q1")
        self.assertFalse(_is_hold_turn(out["trace"][3], Q1), self.explain(out, 3))
        self.assertEqual(out["trace"][3]["keys"], [])
        # The real answer is credited to q1 and q2 is asked.
        self.assertEqual(out["trace"][4]["keys"][:1], ["q1"], self.explain(out, 4))
        self.assert_owed(out, 4, "q2")
        self.assert_credited(out, "q1")
        self.assertEqual(out["keys"], ["q1", "q2", "q3"])
        self.assertNotIn("asked_unanswered", out["outcomes"], out["outcomes"])

    def test_case3_ten_questions_no_limit(self):
        """R9: no cap of our own; still holding q1 after ten questions."""
        script = TEN_IN_A_ROW + (GO_AHEAD, A1)
        out = self.run_call(ON, script)
        self.assert_owed(out, 0, "q1")
        for index in range(1, 10):
            self.assert_hold(out, index, "q1")
        self.assertEqual(out["trace"][9]["keys"], [], "q1 still owed after ten questions")
        self.assert_no_answer_reask_spent(out, 9, "q1")
        self.assert_owed(out, 10, "q1")
        self.assertEqual(out["trace"][11]["keys"][:1], ["q1"], self.explain(out, 11))
        self.assert_credited(out, "q1")

    def test_case4_bare_yes_leaves_hold(self):
        """R3c: a bare "yes" in hold is a go-ahead: q1 asked again."""
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "Yes.", A1))
        self.assert_hold(out, 1, "q1")
        self.assert_owed(out, 2, "q1")
        self.assertFalse(_is_hold_turn(out["trace"][2], Q1), self.explain(out, 2))
        self.assertEqual(out["trace"][2]["keys"], [], "a bare yes is never credited to q1")
        self.assert_credited(out, "q1")

    def test_case4_no_thats_all_leaves_hold(self):
        """R3c: "no, that's all" in hold is a go-ahead: q1 asked again."""
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "No, that's all.", A1))
        self.assert_hold(out, 1, "q1")
        self.assert_owed(out, 2, "q1")
        self.assertFalse(_is_hold_turn(out["trace"][2], Q1), self.explain(out, 2))
        self.assertEqual(out["trace"][2]["keys"], [], "the go-ahead is never credited to q1")
        self.assert_credited(out, "q1")

    def test_case5_answer_in_hold_is_credited(self):
        """R3d: in hold the candidate answers q1: credited, q2 owed."""
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, A1, A2))
        self.assert_hold(out, 1, "q1")
        self.assertEqual(out["trace"][2]["keys"][:1], ["q1"], self.explain(out, 2))
        self.assert_owed(out, 2, "q2")
        self.assert_credited(out, "q1")
        self.assertIn("Freshdesk", " ".join(
            t["text"] for t in out["rows"]["q1"]["turns"] if t["speaker"] == "candidate"))

    def test_case6_go_ahead_with_a_question_stays_in_hold(self):
        """R3 tie-break: "okay, and what would be the work timing?" -> the
        question wins, still in hold."""
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "Okay, okay. And what would be the work timing?",
                                 GO_AHEAD, A1))
        self.assert_hold(out, 1, "q1")
        self.assert_hold(out, 2, "q1")
        self.assert_owed(out, 3, "q1")
        self.assert_credited(out, "q1")

    def test_case7_not_finished_after_moving_on_is_not_an_answer(self):
        """R5 (call turn 8): right after q2 is asked, "No, I haven't finished
        my questions. Does the company provide a cab?" is never credited to
        q2; q2 stays owed; the turn is a hold turn."""
        out = self.run_call(ON, (A1, "No, I haven't finished my questions. Does the company provide a cab?",
                                 GO_AHEAD, A2))
        self.assert_owed(out, 0, "q2")
        self.assertEqual(out["trace"][1]["keys"], ["q1"], "q2 is not filed\n" + self.explain(out, 1))
        self.assert_hold(out, 1, "q2")
        self.assert_no_answer_reask_spent(out, 1, "q2")
        self.assert_owed(out, 2, "q2")
        self.assert_credited(out, "q2")
        self.assertNotIn("cab", " ".join(
            t["text"] for t in out["rows"]["q2"]["turns"] if t["speaker"] == "candidate").lower(),
            "the not-finished turn is not part of q2's answer")

    def test_case7b_not_finished_with_no_question_gets_the_invitation(self):
        """R3b / R5: "wait, I have more questions" with no question yet -> a
        short invitation, hold; q2 never credited."""
        out = self.run_call(ON, (A1, "Wait, I have more questions.", CQ_WFH, GO_AHEAD, A2))
        step = out["trace"][1]
        self.assertEqual(step["keys"], ["q1"], self.explain(out, 1))
        self.assertNotIn(Q2, _turn_text(step), self.explain(out, 1))
        self.assertTrue(INVITATION.search(_turn_text(step)) or HOLD_CHECK.search(_turn_text(step)),
                        self.explain(out, 1))
        self.assert_hold(out, 2, "q2")
        self.assert_owed(out, 3, "q2")
        self.assert_credited(out, "q2")


#: The callback offer's fixed words on main (recorded by running main).
CALLBACK_MARK = "What day and time works for you?"


class TestFlagOnHoldEdges(_ReplayCall):
    """Coordinator's extra cases 10-14 (after the challenger's review)."""

    def test_case10_callback_request_in_hold_takes_the_callback_flow(self):
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "Okay, can you call me in the evening?"))
        self.assert_hold(out, 1, "q1")
        step = out["trace"][2]
        self.assertIn(CALLBACK_MARK, _turn_text(step), "the callback flow, not a hold answer\n"
                      + self.explain(out, 2))
        self.assertNotRegex(_turn_text(step), HOLD_CHECK)
        self.assertNotIn(Q1, _turn_text(step))
        self.assertEqual(step["keys"], [])

    def test_case10_stop_calling_in_hold_is_the_opt_out(self):
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "No, stop calling me."))
        self.assert_hold(out, 1, "q1")
        step = out["trace"][2]
        self.assertIn(phone.PHONE_OPT_OUT_TEXT, _turn_text(step), self.explain(out, 2))
        self.assertNotIn(Q1, _turn_text(step), "never a re-ask of the screening question")
        self.assertNotRegex(_turn_text(step), HOLD_CHECK)

    def test_case10_not_interested_in_hold_is_the_withdrawal_path(self):
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "I'm not interested."))
        self.assert_hold(out, 1, "q1")
        step = out["trace"][2]
        self.assertIn(phone.PHONE_WITHDRAWAL_CONFIRM_TEXT, _turn_text(step), self.explain(out, 2))
        self.assertNotIn(Q1, _turn_text(step), "never a re-ask of the screening question")
        self.assertNotRegex(_turn_text(step), HOLD_CHECK)

    def test_case11_four_cycles_never_file_the_question_unanswered(self):
        """R4/R6: four (question, question, okay) cycles on q1: each first
        question is answer-and-return, each second a hold, each okay a
        re-ask; q1 is never filed and the real answer is credited."""
        cycles = (
            (CQ_HEADCOUNT, CQ_WFH), ("Where is the office located?", "What are the working days?"),
            ("Is there any night shift?", "How big is the team?"),
            ("Who would I report to?", "Are there any incentives?"),
        )
        script = tuple(t for first, second in cycles for t in (first, second, GO_AHEAD)) + (A1,)
        out = self.run_call(ON, script)
        for cycle in range(4):
            base = cycle * 3
            self.assert_owed(out, base, "q1")
            self.assertFalse(_is_hold_turn(out["trace"][base], Q1),
                             "R6: after a go-ahead one question is R1 again\n" + self.explain(out, base))
            self.assert_hold(out, base + 1, "q1")
            self.assert_owed(out, base + 2, "q1")
        self.assertEqual(out["trace"][11]["keys"], [], "q1 still owed after four cycles")
        self.assert_no_answer_reask_spent(out, 11, "q1")
        self.assertEqual(out["trace"][12]["keys"][:1], ["q1"], self.explain(out, 12))
        self.assert_credited(out, "q1")

    def test_case12_question_plus_real_answer_in_hold_is_credited(self):
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "Is it work from home? I have used Freshdesk for tickets.",
                                 A2))
        self.assert_hold(out, 1, "q1")
        self.assertEqual(out["trace"][2]["keys"][:1], ["q1"], "the answer is credited\n" + self.explain(out, 2))
        self.assert_credited(out, "q1")
        self.assertIn("Freshdesk", " ".join(
            t["text"] for t in out["rows"]["q1"]["turns"] if t["speaker"] == "candidate"))

    def test_case13_fillers_in_hold_stay_in_hold(self):
        for filler in ("hmm", "Hello?", "One minute."):
            with self.subTest(filler=filler):
                out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, filler, "Is there any night shift?", GO_AHEAD, A1))
                self.assert_hold(out, 1, "q1")
                step = out["trace"][2]
                self.assertEqual(step["keys"], [], "no credit\n" + self.explain(out, 2))
                self.assertNotIn(Q1, step["instructions"], "no exit\n" + self.explain(out, 2))
                if step["instructions"]:
                    self.assertNotIn(Q1, str(step["fallback"]), "no exit\n" + self.explain(out, 2))
                # Still in hold: the next question is a hold turn, not R1's
                # answer-and-return.
                self.assert_hold(out, 3, "q1")
                self.assert_owed(out, 4, "q1")
                self.assert_credited(out, "q1")

    def test_case13b_a_suppressed_filler_keeps_the_check_as_the_hold_snapshot(self):
        """Brief (zero-question veto): in HOLD the reply snapshot must be the
        check line, never the screening question. A bare "hmm" in hold gets
        no reply, but the snapshot it leaves is what any later fallback
        speaks while the hold is still on."""
        out = self.run_call(ON, (CQ_HEADCOUNT, CQ_WFH, "hmm", "Is there any night shift?"))
        self.assert_hold(out, 3, "q1")  # the hold is still on after the filler
        self.assertNotIn(Q1, str(out["trace"][2]["fallback"]),
                         "snapshot after a filler in hold\n" + self.explain(out, 2))

    def test_case14_the_committed_row_is_the_real_question_with_two_turns(self):
        out = self.run_call(ON, THREE_IN_A_ROW + (GO_AHEAD, A1, A2))
        self.assert_credited(out, "q1")
        turns = out["rows"]["q1"]["turns"]
        self.assertEqual(len(turns), 2, turns)
        self.assertEqual([t["speaker"] for t in turns], ["bot", "candidate"], turns)
        self.assertIn(Q1, turns[0]["text"], "the prompt is the real question")
        self.assertNotRegex(turns[0]["text"], HOLD_CHECK)
        self.assertIn("Freshdesk", turns[1]["text"])


class TestFlagOffIsToday(_ReplayCall):
    """R10: the switch off keeps main's behaviour, pinned by running this
    file on main (5b5828d68) before CORE landed. The pins include main's
    defects on purpose: they are what flag OFF must keep."""

    def test_case8_three_in_a_row_is_main_today(self):
        out = self.run_call(OFF, THREE_IN_A_ROW + (A1, A2, A3))
        for index in range(3):
            self.assertFalse(_is_hold_turn(out["trace"][index], Q1), self.explain(out, index))
        # Main today: the first question is answered and q1 asked again; the
        # wants-info statement ("I would like to know about the role ...") is
        # CREDITED as q1's answer and q2 asked; the next question is answered
        # and q2 asked again (one answer re-ask spent); the real q1 answer is
        # then filed against q2, unanswered.
        self.assertIn(Q1, _turn_text(out["trace"][0]))
        self.assertIn(Q2, _turn_text(out["trace"][1]))
        self.assertIn(Q2, _turn_text(out["trace"][2]))
        self.assertEqual([s["keys"] for s in out["trace"]], [
            [], ["q1"], ["q1"], ["q1", "q2"], ["q1", "q2", "q3"], ["q1", "q2", "q3"]], self.explain(out))
        self.assertEqual(out["outcomes"], ["asked_answered", "asked_unanswered", "asked_answered"])
        self.assertEqual(out["answer_reasks"], {"q2": 1})
        self.assertEqual(out["hold_logs"], [])

    def test_case8b_three_plain_questions_hit_todays_cap(self):
        """Three '?' questions in a row on q1: main's inherited cap."""
        script = (CQ_HEADCOUNT, CQ_WFH, "And what would be the work timing?", A1, A2, A3)
        out = self.run_call(OFF, script)
        for index in range(3):
            self.assertFalse(_is_hold_turn(out["trace"][index], Q1), self.explain(out, index))
        self.assertEqual([s["keys"] for s in out["trace"]], MAIN_8B_KEYS, self.explain(out))
        self.assertEqual(out["outcomes"], MAIN_8B_OUTCOMES, self.explain(out))
        self.assertEqual(out["answer_reasks"], {"q1": 1})
        self.assertEqual(out["hold_logs"], [])


#: Case 8b on main (recorded, see the class docstring): the first question
#: back is free, the second spends q1's one answer re-ask, the third hits the
#: combined cap: q1 is filed unanswered and q2 asked (the owner's call: the
#: CRM question dropped after three questions); the real q1 answer then lands
#: on q2, unanswered.
MAIN_8B_KEYS = [[], [], ["q1"], ["q1", "q2"], ["q1", "q2", "q3"], ["q1", "q2", "q3"]]
MAIN_8B_OUTCOMES = ["asked_unanswered", "asked_unanswered", "asked_answered"]


# ── Case 9: the interest check (R7), on the interest-check harness ────────

from tests import test_m036_interest_check as interest  # noqa: E402
import phone_interest as pi  # noqa: E402

#: The interest harness's own profile plus the hold switch.
INTEREST_ON = {**interest.ON, HOLD_FLAG: "on"}
INTEREST_OFF = {**interest.ON, HOLD_FLAG: "off"}
INTEREST_QS = ("What is this role about?", "Is it remote?")


def _interest_put_again(text: str) -> bool:
    """GUESS: the interest ask put again after a go-ahead in hold (R7) is
    recognised by its wording ("interested ... go ahead with this role")."""
    return bool(re.search(r"interested|go ahead with (?:it|this role)|taking this further", text, re.I))


class _InterestHold(interest._Interest):
    PROFILE = INTEREST_ON

    async def asyncSetUp(self):
        await super().asyncSetUp()
        env = patch.dict(os.environ, self.PROFILE)
        env.start()
        self.addCleanup(env.stop)

    async def said(self, c, text):
        injected, _ = await self._turn(c, text)
        snapshot = getattr(c.agent, "_endpointing_reply_snapshot", None) or {}
        await self.played(c)
        return injected + "\n" + str(snapshot.get("fallback") or "")

    @staticmethod
    async def played(c):
        """GUESS (harness): the bot's reply played in full before the next
        candidate turn, as in the whole-call harness's ``deliver``. The
        interest harness never models delivery, so without this every turn
        reads as a barge-in over the previous reply."""
        c.reply_started.set()
        c.speech_first_audio.set()
        c.reply_handle[0] = _FakeSpeech()
        c.assistant_delivery_complete.set()
        delivered = getattr(c.agent, "_on_reply_delivered", None)
        if callable(delivered):
            value = delivered(False)
            if asyncio.iscoroutine(value):
                await value
        await asyncio.sleep(0)


class TestInterestHold(_InterestHold):
    async def test_case9_two_questions_hold_then_okay_then_yes(self):
        answers = {q: interest._j("question", q.rstrip("?"), question="other") for q in INTEREST_QS}
        c, _, _ = await self.coordinator(answers)
        q1 = self.q1(c)
        first = await self.said(c, INTEREST_QS[0])
        self.assertIn(pi.INTEREST_ANSWER_INSTRUCTION, first, "R7: the first question is today's turn")
        self.assertNotIn(q1, first)
        second = await self.said(c, INTEREST_QS[1])
        self.assertRegex(second, HOLD_CHECK, "the second question in a row is a hold turn")
        self.assertNotIn(pi.INTEREST_ANSWER_INSTRUCTION, second, "the hold reply does not put the interest ask")
        self.assertNotIn(pi.INTEREST_DECIDE_INSTRUCTION, second, "no deferral while the flag is on")
        self.assertNotIn(q1, second)
        again = await self.said(c, "Okay.")
        self.assertNotIn(q1, again, "a bare okay in hold is a go-ahead, not an interest yes")
        self.assertNotRegex(again, HOLD_CHECK)
        self.assertTrue(_interest_put_again(again), again)
        yes = await self.said(c, "Yes.")
        self.assertIn(q1, yes, "a yes to the interest ask starts the screening questions")
        await self._hang_up(c)
        self.assertNotIn("candidate.not_interested", c.client.event_types)

    async def test_case9_three_questions_never_deferred(self):
        qs = INTEREST_QS + ("What is the salary?",)
        answers = {q: interest._j("question", q.rstrip("?"), question="other") for q in qs}
        c, _, _ = await self.coordinator(answers)
        q1 = self.q1(c)
        await self.said(c, qs[0])
        for q in qs[1:]:
            reply = await self.said(c, q)
            self.assertRegex(reply, HOLD_CHECK, q)
            self.assertNotIn(pi.INTEREST_DECIDE_INSTRUCTION, reply, q)
            self.assertNotIn(q1, reply, q)
        await self._hang_up(c)


class TestInterestHoldGoAheads(_InterestHold):
    async def test_case15_no_in_hold_puts_the_interest_ask_again(self):
        for go_ahead in ("No.", "Nahi.", "That's all."):
            with self.subTest(go_ahead=go_ahead):
                answers = {q: interest._j("question", q.rstrip("?"), question="other") for q in INTEREST_QS}
                c, _, _ = await self.coordinator(answers)
                q1 = self.q1(c)
                await self.said(c, INTEREST_QS[0])
                second = await self.said(c, INTEREST_QS[1])
                self.assertRegex(second, HOLD_CHECK)
                again = await self.said(c, go_ahead)
                self.assertNotIn(pi.INTEREST_CLARIFY_INSTRUCTION, again, "never the bad-time clarifier")
                self.assertNotIn(pi.INTEREST_DECLINED_CLOSE_INSTRUCTION, again, "never the outro")
                self.assertNotIn(q1, again)
                self.assertNotRegex(again, HOLD_CHECK)
                self.assertTrue(_interest_put_again(again), again)
                await self._hang_up(c)
                self.assertNotIn("candidate.not_interested", c.client.event_types)


class TestInterestOffIsToday(_InterestHold):
    PROFILE = INTEREST_OFF

    async def test_case9_off_two_answered_then_deferred(self):
        qs = INTEREST_QS + ("What is the salary?",)
        answers = {q: interest._j("question", q.rstrip("?"), question="other") for q in qs}
        c, _, _ = await self.coordinator(answers)
        first = await self.said(c, qs[0])
        second = await self.said(c, qs[1])
        third = await self.said(c, qs[2])
        self.assertIn(pi.INTEREST_ANSWER_INSTRUCTION, first)
        self.assertIn(pi.INTEREST_ANSWER_INSTRUCTION, second)
        self.assertIn(pi.INTEREST_DECIDE_INSTRUCTION, third)
        await self._hang_up(c)


if __name__ == "__main__":
    unittest.main()
