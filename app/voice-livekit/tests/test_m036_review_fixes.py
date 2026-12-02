"""M036 S24 + S25: the fixes for the adversarial review of 2026-12-02
(C:\\tmp\\m036\\runs\\combined-review.md). One class per finding; each test
failed on the reviewed head (0f620969) and passes with the fix.

Synthetic generic phrases only; no provider, no network.
"""
from __future__ import annotations

import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import phone  # noqa: E402
import phone_casual_acks as ca  # noqa: E402
import phone_missed_answer as ma  # noqa: E402
import phone_question_slots as slots  # noqa: E402
from tests import test_m036_demo_call_whole_call as wc  # noqa: E402
from tests import test_m036_general_followups as g  # noqa: E402
from tests import test_phone_gate as tpg  # noqa: E402
from tests.test_m036_demo_call_missed_answers import ON, PROD  # noqa: E402
from tools import m036_combined_eval as ev  # noqa: E402

VOICE = Path(__file__).resolve().parents[1]
Q = g.Q
#: The demo call's own shapes (generic phrases).
DEMO_DEFERRAL = "I'll get to that, but I want to understand, check, you know, if you have heard about Acmex."
DEMO_LATE = "When I say development, what I meant is software development. So those are tech courses itself."


# ── B1 ────────────────────────────────────────────────────────────────────

class TestB1QuestionBackReader(unittest.TestCase):
    FALSE_POSITIVES = (
        ("q1", "Currently I am a business development associate at Acme. Before that, I was in customer support at Bigco"),
        ("q1", "I work at Acme in inside sales. Before that, I did my graduation in commerce"),
        ("q1", "First I would like to introduce myself, my name is Rahul and I am a BDA at Acme"),
        ("q1", "First let me introduce myself, I am Priya, working as an admission counsellor"),
        ("q1", "I'll come to that, my name is Rahul and I sold courses at Unacademy"),
        ("q1", "Can you tell, I am Rahul and I handled admissions counselling at an edtech"),
        ("q2", "Mostly above target. Before that, at my first job I was below target in the first quarter"),
    )

    def test_the_review_false_positives_are_not_question_backs(self):
        for key, text in self.FALSE_POSITIVES:
            with self.subTest(text=text):
                self.assertIsNone(ma.question_back_shape(Q[key], text))

    def test_real_deferrals_and_indirect_questions_still_read(self):
        self.assertEqual(ma.question_back_shape(Q["q6"], DEMO_DEFERRAL), "deferral")
        self.assertEqual(ma.question_back_shape(
            Q["q6"], "I will come to that, but first I want to check whether you have heard of Acmex."), "deferral")
        self.assertEqual(ma.question_back_shape(Q["q6"], "I'll tell you that later."), "deferral")
        self.assertEqual(ma.question_back_shape(
            Q["q9"], "Before I answer, can you tell me where the office is exactly."), "deferral")
        self.assertEqual(ma.question_back_shape(
            Q["q2"], "Do you know what the targets are for this role."), "indirect")

    def test_a_turn_with_slots_evidence_or_a_decline_is_never_a_question_back(self):
        self.assertTrue(ma.question_back_blocked({"disposition": "answered", "slots": {"current": "6"}}))
        self.assertTrue(ma.question_back_blocked({"disposition": "answered", "answer_evidence": True}))
        self.assertTrue(ma.question_back_blocked({"disposition": "declined"}))
        self.assertFalse(ma.question_back_blocked({"disposition": "answered"}))
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertIn("phone_missed_answer.question_back_blocked(\n"
                      "                phone.phone_turn_dimensions(question.objective_text, None, text),", source)


class TestB1WholeCall(wc.TestDemoCallReplayed):
    def test_an_ordinary_q1_walk_through_is_committed_at_once(self):
        walk = ("Currently I am a business development associate at Acme. "
                "Before that, I was in customer support at Bigco.")
        script = (("q1", walk), ("q2", "I hit around 110 percent of target most months."))
        on = self.run_call(ON, script=script)
        off = self.run_call(PROD, script=script)
        self.assertEqual(on["trace"][0]["keys"], ["q1"])
        self.assertEqual(on["keys"], off["keys"])
        self.assertNotIn("question_back_deferral", on["s24"])


# ── B2 ────────────────────────────────────────────────────────────────────

REVIEW_QUESTIONS = (
    "I meant is the role work from home",
    "Sorry I meant which location is the office",
    "When I said evening I meant should I come at six",
    "I mean to say the incentive structure, how it works",
    "What I meant was whether there is any training period",
    "When I said joining I need to know the joining date",
    "Correction, I need to know about the shift timings",
    "What I meant is the salary range for this role",
    "So what I mean is, is the job permanent or contract",
    "When I said night shift, I meant is there any night shift",
    "What I meant was, does the company provide cab facility",
    "I meant is there a cab facility",
    "When I said Koramangala, how far is the office from the metro",
    "When I said Koramangala, I meant which floor and building",
)
VERDICTS = ("question", "other", "unclear", "unavailable")
LATE_ACK_MARK = "added to or corrected one of their earlier answers"
OFF_SCRIPT = tuple(row for row in wc.SCRIPT if row[1] not in {
    "About three hours of talk time and around eighty calls a day.",
    "I have done day shifts before and the office is fine for me.",
    "My current fixed CTC is six lakhs.",
    "Software development courses, so tech courses, yes."})


class TestB2Reader(unittest.TestCase):
    def test_no_review_question_is_a_late_statement(self):
        for text in REVIEW_QUESTIONS:
            with self.subTest(text=text):
                self.assertFalse(ma.qna_late_statement(text))

    def test_the_demo_clarification_is_still_a_statement(self):
        self.assertTrue(ma.qna_late_statement(DEMO_LATE))
        self.assertTrue(ma.qna_late_statement(wc.LATE))


class TestB2Closing(wc.TestDemoCallReplayed):
    def closing(self, profile, text, verdict):
        def window(answers=(), **kw):
            if verdict == "unavailable":
                return tpg._qna_window({}, fail=True, **kw)
            return tpg._qna_window({text: tpg._qna_verdict(verdict, text)}, **kw)
        script = wc.SCRIPT if profile is ON else OFF_SCRIPT
        with patch.object(wc, "_qna_window", window):
            return self.run_call(profile, script=script, closing=text)["closing"] or ""

    def test_every_review_question_is_answered_as_today_under_every_verdict(self):
        for text in REVIEW_QUESTIONS:
            for verdict in VERDICTS:
                with self.subTest(text=text, verdict=verdict):
                    on = self.closing(ON, text, verdict)
                    self.assertNotIn(LATE_ACK_MARK, on)
                    self.assertEqual(on, self.closing(PROD, text, verdict))

    def test_a_question_verdict_is_never_overridden(self):
        on = self.closing(ON, wc.LATE, "question")
        self.assertNotIn(LATE_ACK_MARK, on)
        self.assertIn("Answer the candidate's question", on)

    def test_the_demo_clarification_is_acknowledged_when_the_judge_is_not_sure(self):
        for verdict in ("other", "unclear", "unavailable"):
            with self.subTest(verdict=verdict):
                self.assertIn(LATE_ACK_MARK, self.closing(ON, wc.LATE, verdict))


# ── S1 ────────────────────────────────────────────────────────────────────

class TestS1OneInterventionPerQuestion(wc.TestDemoCallReplayed):
    def test_a_question_back_then_a_correction_is_one_s24_intervention(self):
        script = (
            ("q1", "I lead inside sales at an online learning company."),
            ("q2", "I hit around 110 percent of target most months."),
            ("q3", "I will come to that, but first I want to check whether you have heard of Acmex."),
            ("q3", "By the way, it is not Acme, it is Acmex."),
            ("q3", "About three hours of talk time and around eighty calls a day."),
        )
        out = self.run_call(ON, script=script)
        repairs = [c for c in out["s24"] if c.startswith(("missed_repair_", "question_back_"))]
        self.assertEqual(repairs, ["question_back_deferral"])
        held = [step for step in out["trace"] if step["owed"] == "q3" and "q3" not in step["keys"]]
        self.assertEqual(len(held), 1, [s["text"] for s in held])


# ── S2 / S3 ───────────────────────────────────────────────────────────────

class TestS2BareYesNo(unittest.TestCase):
    YES_WORDS = ("Sure.", "Okay sure.", "Haan ji.", "Yeah.", "Yep.", "Of course.", "um, yeah.", "Ji haan.")
    NO_WORDS = ("Nahi.", "No.", "Nope.", "uh, no.", "Not really.")

    def test_short_replies_read_as_yes_or_no(self):
        for text in self.YES_WORDS:
            self.assertEqual(ma.slot_reading_text(text), "Yes.", text)
        for text in self.NO_WORDS:
            self.assertEqual(ma.slot_reading_text(text), "No.", text)
        self.assertEqual(ma.slot_reading_text("um, I stay in HSR."), "I stay in HSR.")

    def test_the_bare_repair_is_the_day_shift_and_office_shape_only(self):
        dims = lambda key, text: phone.phone_turn_dimensions(Q[key], None, text)  # noqa: E731
        for key in ("q3", "q5", "q7", "q9", "q10"):
            for text in ("Sure.", "Haan ji.", "Okay sure.", "Yes."):
                with self.subTest(key=key, text=text):
                    self.assertIsNone(ma.missed_answer_kind(Q[key], text, dims(key, text)))
        for text in ("Sure.", "Haan ji.", "Okay sure."):
            self.assertEqual(ma.missed_answer_kind(Q["q4"], text, dims("q4", text)), ma.BARE_BINARY)

    def test_s13_then_asks_exactly_what_it_asks_after_yes(self):
        for key in ("q7", "q9", "q10"):
            resolved = slots.resolve_question_spec(Q[key])
            want = slots.select_missing_slot(resolved, ["Yes."], Q[key])
            for text in ("Sure.", "Haan ji.", "Okay sure."):
                with self.subTest(key=key, text=text):
                    self.assertEqual(slots.select_missing_slot(resolved, [ma.slot_reading_text(text)], Q[key]), want)

    def test_the_slot_reading_is_used_only_with_s24_on(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertIn("phone_missed_answer.slot_reading_text(text) if missed_answer_repair else text,", source)


class TestS3Fragments(unittest.TestCase):
    def test_a_yes_fragment_is_never_repaired(self):
        for text in ("Yes,", "Sure,", "Haan ji,", "Okay sure -", "Yes..."):
            with self.subTest(text=text):
                dims = phone.phone_turn_dimensions(Q["q4"], None, text)
                self.assertIsNone(ma.missed_answer_kind(Q["q4"], text, dims))


# ── S4 ────────────────────────────────────────────────────────────────────

NON_PAY = Q["q5"]
REVIEW_PAY_QUESTIONS = (
    "Whitefield, nice. So your CTC is 6.5 lakhs, is that fixed?",
    "Ha, love it. And your current package is Rs. 50000 a month, would you be okay with a cut?",
    "Nice! Share your current CTC with me, and how long did you stay in each company?",
    "Ha, nice one. Your current CTC, roughly",
    "Haha. Aur aapka current CTC kitna hai",
    "Nice. And the current CTC you are drawing",
    "Lovely. And what about your current salary",
    "Sounds great!! Your salary expectations.. would you be flexible",
)
REMARKS = ("Ha, nice.", "Oh lovely, that sounds fun!", "Whitefield, nice.", "Got it.", "")
PAY_ASKS = (
    "What's your current CTC?", "So your CTC is 7.5 lakhs, is that right?", "And your package is Rs. 40000 a month?",
    "Your current CTC, roughly", "Could you share your salary", "Your expected LPA..", "What about the package",
    "And the CTC you are drawing now", "Is your salary fixed or variable?",
)


class TestS4PayQuestionsStillVetoed(unittest.TestCase):
    def veto(self, speech, casual):
        kwargs = {"casual_remark": True} if casual else {}
        return (phone.phone_streamed_tail_hard_veto(speech, NON_PAY, candidate_text="Two years each.", **kwargs),
                phone.phone_generated_reply_rejection_reason(
                    speech, NON_PAY, allow_closing=False, candidate_text="Two years each.", **kwargs))

    def test_the_review_list(self):
        for speech in REVIEW_PAY_QUESTIONS:
            with self.subTest(speech=speech):
                today, casual = self.veto(speech, False), self.veto(speech, True)
                self.assertEqual(today[0], "compensation_drift")
                self.assertEqual(casual[0], "compensation_drift")
                if today[1] == "compensation_drift":
                    self.assertEqual(casual[1], "compensation_drift")

    def test_a_generated_set_of_remark_plus_pay_question(self):
        for remark in REMARKS:
            for ask in PAY_ASKS:
                speech = (remark + " " + ask).strip()
                with self.subTest(speech=speech):
                    today, casual = self.veto(speech, False), self.veto(speech, True)
                    for t, c in zip(today, casual):
                        if t == "compensation_drift":
                            self.assertEqual(c, "compensation_drift")
                    # Every stream prefix that is vetoed today because of the
                    # pay question is vetoed on a casual turn too.
                    for cut in range(len(remark) + 1, len(speech) + 1):
                        prefix = speech[:cut]
                        if phone._COMPENSATION_OBJECTIVE_RE.search(prefix[len(remark):]) \
                                and self.veto(prefix, False)[0] == "compensation_drift":
                            self.assertEqual(self.veto(prefix, True)[0], "compensation_drift", prefix)

    def test_the_splitter_keeps_numbers_abbreviations_and_ellipses_whole(self):
        self.assertEqual(ca._sentence_pieces("So your CTC is 6.5 lakhs, is that fixed?"),
                         ["So your CTC is 6.5 lakhs, is that fixed?"])
        self.assertEqual(ca._sentence_pieces("Ha. Rs. 500 a month, okay?"), ["Ha.", " Rs. 500 a month, okay?"])
        self.assertEqual(len(ca._sentence_pieces("Your salary.. would you be flexible")), 1)

    def test_a_complete_pay_remark_is_still_allowed(self):
        speech = "Ha, a fat salary hike would cheer anyone up! So, how long did you stay in each company?"
        self.assertEqual(self.veto(speech, False)[0], "compensation_drift")
        self.assertIsNone(self.veto(speech, True)[0])


# ── S5 / S6 ───────────────────────────────────────────────────────────────

class TestS5HardshipHoldsForTheExchange(unittest.TestCase):
    def test_a_continuation_final_never_clears_a_hardship(self):
        ledger = ca.PhoneCasualLedger()
        ledger.observe("My father passed away last month.")
        ledger.note_exchange(7, "My father passed away last month.")
        ledger.observe("so I had to leave that job.")
        ledger.note_exchange(7, "so I had to leave that job.")
        self.assertFalse(ledger.offer("advance"))
        self.assertEqual(ledger.last_reason, "hardship_turn")
        # The next exchange starts clean.
        ledger.observe("I handled about eighty calls a day.")
        ledger.note_exchange(8, "I handled about eighty calls a day.")
        self.assertTrue(ledger.offer("advance"))

    def test_the_coordinator_notes_each_exchange(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertIn('casual_ledger.note_exchange(exchange_state["id"], text)', source)


class TestS6ReconnectLeg(unittest.TestCase):
    def test_a_reconnect_leg_has_no_banter(self):
        ledger = ca.PhoneCasualLedger()
        ledger.start_reconnect_leg()
        self.assertEqual(ledger.sticky, ca.STICKY_RECONNECT)
        self.assertEqual(ca.STICKY_RECONNECT, "reconnect_leg")
        self.assertFalse(ledger.offer("advance"))
        self.assertFalse(ledger.offer("question_back"))
        self.assertEqual(ledger.last_reason, "sticky_reconnect_leg")

    def test_the_coordinator_starts_it_on_a_restored_leg(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertRegex(source, r"if _probe_restored_leg\(\):\n(?:\s+#.*\n)*\s+casual_ledger\.start_reconnect_leg\(\)")


# ── S7 ────────────────────────────────────────────────────────────────────

class TestS7TotalCap(unittest.TestCase):
    def budget(self, ledger, run_id, balance=10.0, prices=(1.0, 1.0)):
        return ev.Budget(cap=5.0, stop=4.5, prices=prices, ledger=ledger, balance=lambda: balance, run_id=run_id)

    def test_a_second_run_counts_the_first(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "total.json"
            first = self.budget(ledger, "run-a", prices=(1_000_000.0, 0.0))
            for _ in range(4):
                first.before_request(0, max_tokens=0)
                first.after_request({"prompt_tokens": 1})  # 1 USD each
            second = self.budget(ledger, "run-b", prices=(1_000_000.0, 0.0))
            self.assertGreaterEqual(second.measured(), 4.0)
            with self.assertRaises(ev.BudgetStop):
                second.before_request(3, max_tokens=0)  # 1 USD worst case would cross 4.5
            state = json.loads(ledger.read_text())
            self.assertEqual(set(state["runs"]), {"run-a", "run-b"})
            self.assertEqual(state["first_start_balance"], 10.0)

    def test_the_first_balance_is_kept_across_runs(self):
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "total.json"
            self.budget(ledger, "run-a", balance=10.0)
            later = self.budget(ledger, "run-b", balance=6.0)  # 4 USD spent since the first run started
            self.assertGreaterEqual(later.measured(), 4.0)

    def test_the_worst_case_uses_the_request_token_limit(self):
        with tempfile.TemporaryDirectory() as tmp:
            budget = self.budget(Path(tmp) / "t.json", "r", prices=(0.0, 1_000_000.0))
            self.assertAlmostEqual(budget.worst_case(0, max_tokens=480), 480.0)
            self.assertAlmostEqual(budget.worst_case(0), float(ev.MAX_OUTPUT_TOKENS))

    def test_low_prices_and_a_fresh_ledger_path_are_refused(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = str(Path(tmp) / "o")
            with self.assertRaises(SystemExit):
                ev.main(["run", "--dry-run", "--cap-usd", "1", "--switch", "PHONE_CASUAL_ACKS", "--out", out,
                         "--input-usd-per-mtok", "0.01"])
            with self.assertRaises(SystemExit):
                ev.main(["run", "--cap-usd", "1", "--switch", "PHONE_CASUAL_ACKS", "--out", out,
                         "--env-file", str(Path(tmp) / "missing.env"), "--ledger", str(Path(tmp) / "new.json")])
            self.assertFalse(ev._holds_ledger(Path(tmp) / "new.json"))
        self.assertEqual(ev.DEFAULT_LEDGER, Path(r"C:\tmp\m036\runs\combined-eval-spend.json"))


# ── NOTEs ─────────────────────────────────────────────────────────────────

class TestNotes(unittest.TestCase):
    def test_note1_the_first_question_never_gets_the_free_permission(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertIn('_casual_note("declined_first_question")  # review NOTE 1', source)

    def test_note7_a_speculative_pass_is_never_casual(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertIn("review NOTE 7: a speculative pass is never casual", source)

    def test_note12_the_stand_aside_log_counts_only_guarded_turns(self):
        source = (VOICE / "phone.py").read_text(encoding="utf-8")
        self.assertIn('if self._turn_policy == "substantive" or model_followup:', source)

    def test_note13_words_before_the_question_on_decimals(self):
        self.assertEqual(ev.words_before_question("Nice. So your CTC is 6.5 lakhs, is that fixed?"), 1)


if __name__ == "__main__":
    unittest.main()
