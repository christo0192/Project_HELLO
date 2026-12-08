"""The interest check AND S27 on together (A9), what is never scored (A6), and
the code-first dry-run check (rule 4: a figure reply to a part ask on q2 is
stored asked_answered)."""

from __future__ import annotations

import os
from unittest.mock import AsyncMock, patch

import gate_judge
import phone
import phone_auto_parts as ap
import phone_interest as pi
from tests.test_m036_auto_question_parts_call import ON_CODE, TURN, _S27Call, plan_of

BOTH = {**ON_CODE, pi.FLAG: "on"}


class _Both(_S27Call):
    INTEREST = True

    async def coordinator(self, **kwargs):
        original = phone.PhoneGateResult

        def result(*args, **kw):
            return original(*args, **{**kw, "interest_open": self.INTEREST})

        with patch.object(phone, "PhoneGateResult", result):
            return await super().coordinator(**kwargs)

    def decisions(self, out):
        return [l["error_category"] for l in out["s27_log"] if l["error_category"].startswith("code_")]


class TestInterestThenS27(_Both):
    def test_yes_then_a_half_answer_gets_its_part_ask(self):
        with patch.dict(os.environ, {"PHONE_INTEREST_CHECK": "on"}):
            out = self.run27(BOTH, (
                ("q10", "Yes, sure."),
                ("q10", TURN[9]),
                ("q10", "Mostly data science and full stack, around one lakh each."),
                ("q11", "Top seller twice."),
            ), plan=plan_of(("q10", "q11")))
        self.assertEqual(out["keys"], ["q10", "q11"])
        self.assertEqual(self.decisions(out)[0], "code_ask")
        self.assertEqual(len(out["auto"]), 1)

    def test_interest_words_are_never_held_for_question_one(self):
        judge = AsyncMock(return_value=gate_judge.JudgeVerdict(
            intent="interested", evidence="go ahead", confidence=0.9, callback=None, question=None))
        with patch.dict(os.environ, {"PHONE_INTEREST_CHECK": "on"}), patch.object(gate_judge, "call_judge", judge):
            out = self.run27(BOTH, (
                # The interest reply carries a ticket figure; it must not count for q10 (D2).
                ("q10", "Yes, I sold data science courses at one lakh each, go ahead."),
                ("q10", TURN[9]),
                ("q10", "Python courses, eighty thousand each."),
                ("q11", "Top."),
            ), plan=plan_of(("q10", "q11")))
        # q10's own reply leaves courses and ticket missing: they are asked.
        self.assertEqual(self.decisions(out)[0], "code_ask")
        self.assertIn("q10", out["keys"])

    def test_interest_turns_never_reach_a_plan_key(self):
        """A6: the interest reply, the clarifier and the answers create no
        boundary, no progress row and no committed answer."""
        reading = AsyncMock(side_effect=AssertionError("no reading"))
        with patch.dict(os.environ, {"PHONE_INTEREST_CHECK": "on"}), patch.object(ap, "request_reading", reading):
            out = self.run27(BOTH, (("q10", "No."), ("q10", "Nahi.")), plan=plan_of(("q10", "q11")))
        self.assertEqual(out["keys"], [])
        self.assertEqual(out["rows"], {})
        self.assertEqual(self.decisions(out), [])


#: q2 as the real deriver returned it (paid check run 1): two figure parts.
Q2_DERIVED = {"v": "qp3", "items": [
    {"label": "what sales targets they were given in previous role", "kind": "figure", "hints": {"cues": ["sales targets"]}},
    {"label": "what they achieved", "kind": "figure", "hints": {"cues": ["achieved"]}}]}


class TestRuleFourQ2FigureReply(_S27Call):
    def test_a_figure_reply_to_the_q2_part_ask_is_answered(self):
        plan = tuple({**row, "parts": Q2_DERIVED} if row["key"] == "q2" else row for row in plan_of(("q2", "q11")))
        out = self.run27(ON_CODE, (
            ("q2", "uh Yeah, so I got around uh 20K dollars as a sales target."),  # target G, achieved M
            ("q2", "I achieved about eighteen K."),  # a figure reply to the part ask
            ("q11", "Top."),
        ), plan=plan)
        self.assertEqual(len(out["auto"]), 1)
        self.assertEqual(out["outcomes"]["q2"], "asked_answered")


from tests.test_m036_conflict_hold import Q10_1733, _ConflictCall, s27_events  # noqa: E402


class TestInterestThenConflictHold(_ConflictCall):
    async def coordinator(self, **kwargs):
        original = phone.PhoneGateResult

        def result(*args, **kw):
            return original(*args, **{**kw, "interest_open": True})

        with patch.object(phone, "PhoneGateResult", result):
            return await super().coordinator(**kwargs)

    def test_yes_then_the_1733_conflict_sequence_holds_and_asks_the_part(self):
        script = (
            ("q10", "Yes."),
            ("q10", Q10_1733),
            ("q10", "Yes, I moved from MBA programs to tech courses last year, full stack mostly."),
            ("q10", "Around one lakh each."),
            ("q2", "My target was ten enrolments a month and I usually hit twelve."),
            ("q11", "Top seller twice."),
        )
        with patch.dict(os.environ, {"PHONE_INTEREST_CHECK": "on"}):
            out = self.run_conflict(BOTH, script, owe_before=(1,))
        self.assertEqual(s27_events(out)[:2], ["conflict_hold", "conflict_hold_part_ask"])
        self.assertNotIn("q10", out["trace"][2]["keys"])
        self.assertIn("q10", out["keys"])
