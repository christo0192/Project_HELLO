"""2026-12-02 demo call: reproductions of the missed answers, and the S24 fix.

Every test here drives the REAL native coordinator (the S13 / S15 harnesses,
S12 virtual clock, in-memory fakes, no providers). Two profiles:

* ``PROD``: the call's deployed voice profile (master ON, every child ON
  except ``PHONE_BULBUL_V4`` and the new ``PHONE_MISSED_ANSWER_REPAIR``,
  model-worded follow-ups). Every reproduction still shows the call's
  behaviour here (the defect is pinned, not hidden).
* ``ON``: the same profile with S24 (``PHONE_MISSED_ANSWER_REPAIR``) ON. The
  owner's expected behaviour holds: a missed answer gets ONE repair of the
  same question before the call moves on.

Candidate lines are short synthetic paraphrases with the call's shapes. The
repair budgets are fresh in every schedule and the call is inside every time
gate.
"""
from __future__ import annotations

import functools
import unittest
from unittest.mock import patch

from tests import test_m036_continuation_carry as carry
from tests import test_m036_delivered_qna_close as s15
from tests import test_m036_general_followups as g
from tests.test_m036_preoutput_cancel import _Schedule
from tests.test_phone_gate import _default_state, _make_native_coordinator, _qna_verdict, _qna_window
import agent as agent_mod
import phone_m036_bundle

S24 = "PHONE_MISSED_ANSWER_REPAIR"
#: The deployed voice profile at the time of the call (orchestrator-verified).
PROD = {
    **{name: "on" for name in phone_m036_bundle.CHILD_NAMES},
    "PHONE_M036_BUNDLE": "on",
    "PHONE_BULBUL_V4": "off",
    S24: "off",
    "PHONE_M036_SIMULATION": "off",
    # M036 S26 came after the call and ships dark: the deployed profile keeps it off.
    "PHONE_DOUBT_PART_ASK": "off",
    # M036 S27 rides S26 and ships dark too.
    "PHONE_AUTO_QUESTION_PARTS": "off",
    # M036 S28 (candidate Q&A hold) came after the call and ships dark too.
    "PHONE_CANDIDATE_QNA_HOLD": "off",
    "PHONE_FOLLOWUP_WORDING": "model",
    "PHONE_RECONNECT_PROBES": "fresh",
}
ON = {**PROD, S24: "on"}

Q = g.Q
#: Synthetic lines with the call's shapes.
CORRECTION = "By the way, it is not Acme, it is Acmex."                  # q3 reply
BARE_YES = "Sure."                                                        # q4 reply
DEFLECTION = ("I will come to that, but first I want to check whether you "
              "have heard of Acmex.")                                     # q6 reply, no '?'
GARBLED = "No. Regular score which is into normal gardening."            # q10 reply
CONTINUATION = "I have done day shifts before and yes, I am fine working from that office."
Q5_ANSWER = "I have worked at only one company for three years, I joined as an intern and grew there."
LATE_CLARIFICATION = ("When I said development, I meant software development, so those "
                      "count as tech courses.")
INVITE = ("Got it. Before we wrap up, do you have any questions for me about the role, "
          "the team, or the process?")
#: The Q&A "answer the candidate's question" instruction (lower-cased by the harness).
ANSWER_QUESTION_MARK = "answer the candidate's question like a warm, genuine human recruiter"
LACKS_DETAILS_MARK = "when you don't have a detail"


def s24_categories(hooks):
    return [
        call.kwargs.get("error_category")
        for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
        if call.kwargs.get("error_type") == "phone_missed_answer"
    ]


class _DemoPlan(g._S13Coordinator):
    """One delivered planned question, then the next plan item (or none)."""

    async def _turns(self, clock, texts):
        result = await self.run_turns(clock, texts)
        return result

    def one_turn(self, questions, text, profile):
        type(self).QUESTIONS = tuple(questions)
        captured = {}
        original = self.close

        async def close(hooks):
            captured["s24"] = s24_categories(hooks)
            await original(hooks)
        with patch.object(self, "close", close):
            out = self.run_virtual(lambda clock: self.run_turns(clock, [text]), profile)
        out["s24"] = captured.get("s24", [])
        return out, out["trace"][0]

    def assert_today(self, out, step, key, next_text):
        """The call's behaviour (S24 OFF): committed unanswered, moved on."""
        self.assertEqual(step["keys"], [key])
        self.assertEqual(out["outcomes"], ["asked_unanswered"])
        if next_text:
            self.assertIn(next_text, step["instructions"])
        self.assertEqual(out["s24"], [])

    def assert_repaired(self, out, step, owed_text, next_text, category, *, objective=True):
        detail = "committed=%s s24=%s objective=%r" % (
            step["keys"], out["s24"], (step["objective"] or "")[:60])
        self.assertEqual(step["keys"], [], "the missed key was committed: " + detail)
        if objective:
            self.assertEqual(step["objective"], owed_text, "the reply left the owed question: " + detail)
        self.assertIn(owed_text, step["instructions"], detail)
        if next_text:
            self.assertNotIn(next_text, step["instructions"], "handed the NEXT question: " + detail)
        self.assertIn(category, out["s24"], detail)


class TestDemoCallMissedAnswerReproductions(_DemoPlan):
    def test_rc1_q3_off_topic_correction_gets_the_question_again(self):
        """RC1. q3 (optional): a correction of an earlier detail is
        substantive (ANSWERED, topic unrelated); S07 / S13 abstain. Today:
        committed `asked_unanswered`, the model is handed q4. S24: ONE
        repair of q3 (kind ``correction``)."""
        plan = (("q3", Q["q3"]), ("q4", Q["q4"]))
        off, step = self.one_turn(plan, CORRECTION, PROD)
        self.assert_today(off, step, "q3", Q["q4"])
        on, step = self.one_turn(plan, CORRECTION, ON)
        self.assert_repaired(on, step, Q["q3"], Q["q4"], "missed_repair_correction")

    def test_rc1_q6_deflection_without_question_mark_returns_to_current_ctc(self):
        """RC1b. q6 (mandatory): a deferral plus an unpunctuated question back
        reads ANSWERED today and the model is handed q7. S24: the turn takes
        the inherited question-back route (answered briefly, then the SAME
        question); nothing commits."""
        plan = (("q6", Q["q6"]), ("q7", Q["q7"]))
        off, step = self.one_turn(plan, DEFLECTION, PROD)
        self.assert_today(off, step, "q6", Q["q7"])
        on, step = self.one_turn(plan, DEFLECTION, ON)
        self.assert_repaired(on, step, Q["q6"], Q["q7"], "question_back_deferral", objective=False)

    def test_rc1_q10_garbled_reply_is_repaired_before_the_wind_down(self):
        """RC1. q10 (optional, last question): a garble on a reviewed
        two-part question settles nothing (both parts UNCERTAIN). Today:
        committed, straight to the Q&A invite. S24: ONE repair (``garble``)."""
        plan = (("q10", Q["q10"]),)
        off, step = self.one_turn(plan, GARBLED, PROD)
        self.assert_today(off, step, "q10", None)
        on, step = self.one_turn(plan, GARBLED, ON)
        self.assert_repaired(on, step, Q["q10"], None, "missed_repair_garble")

    def test_rc2_q4_bare_affirmative_to_two_part_question_gets_one_follow_up(self):
        """RC2. q4 (mandatory, two parts): a bare "Sure." settles neither part
        (S13 abstains by design). Today: committed, q5 next. S24: ONE
        model-worded ask naming both open parts (``bare_binary``)."""
        plan = (("q4", Q["q4"]), ("q5", Q["q5"]))
        off, step = self.one_turn(plan, BARE_YES, PROD)
        self.assert_today(off, step, "q4", Q["q5"])
        on, step = self.one_turn(plan, BARE_YES, ON)
        self.assert_repaired(on, step, Q["q4"], Q["q5"], "missed_repair_bare_binary")
        self.assertIn("whether they have worked day shifts before", step["instructions"])
        self.assertIn("Koramangala Bangalore office", step["instructions"])

    def test_rc2_filler_before_yes_reaches_the_s13_follow_up(self):
        """RC2 (2026-11-30 "um, yeah." on q10): a leading filler made both q10
        parts UNCERTAIN, so S13 abstained. S24 ON: the filler is read past and
        S13 asks the one missing part (products)."""
        plan = (("q10", Q["q10"]), ("kx", g.NEXT_Q))
        off, step = self.one_turn(plan, "um, yeah.", PROD)
        self.assertEqual(step["keys"], ["q10"])
        on, step = self.one_turn(plan, "um, yeah.", ON)
        self.assertEqual(step["keys"], [])
        self.assertIn("general_hold", on["s13"])


class TestDemoCallSureThenAnswer(_DemoPlan):
    """RC3 re-shaped (brief decision 4): with RC2, the bare "Sure." is no
    longer committed and sealed, so the real answer lands on q4's own row."""

    def test_sure_then_the_real_answer_is_committed_on_q4_as_answered(self):
        type(self).QUESTIONS = (("q4", Q["q4"]), ("q5", Q["q5"]))
        out = self.run_virtual(lambda clock: self.run_turns(clock, [BARE_YES, CONTINUATION]), ON)
        first, second = out["trace"]
        self.assertEqual(first["keys"], [], "one follow-up, nothing committed")
        self.assertEqual(second["keys"], ["q4"])
        self.assertEqual(out["outcomes"], ["asked_answered"])
        q4_words = self.words(out, "q4")
        self.assertIn("day shifts before", q4_words)
        self.assertIn(Q["q5"], second["instructions"], "then the plan moves on")

    def test_off_profile_keeps_the_call_record(self):
        type(self).QUESTIONS = (("q4", Q["q4"]), ("q5", Q["q5"]))
        out = self.run_virtual(lambda clock: self.run_turns(clock, [BARE_YES]), PROD)
        self.assertEqual(out["outcomes"], ["asked_unanswered"])


class TestRemainingSplitAnswerGap(carry._CarryCase):
    """RC3 remaining gap (NOT built, rca-jerin-FIX-BRIEF.md decision 4): a
    non-binary first fragment is committed and sealed at the next reply's
    first audio; the continuation said over the next line rides the next
    row and the owner row stays `asked_unanswered`."""

    FIRST = "Well, I think that should be okay mostly."

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": "q4", "text": Q["q4"], "mandatory": True, "hint": None},
            {"key": "q5", "text": Q["q5"], "mandatory": False, "hint": None},
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = Q["q4"]
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def _run(self, profile):
        schedule = _Schedule(resume=0.6, frame=0.3, finals=(CONTINUATION,), speech=4.0)
        with patch.object(carry, "_FIRST", self.FIRST), patch.object(carry, "_Q2", Q["q5"]), \
                patch.object(carry, "_ANSWER_Q2", Q5_ANSWER):
            return self.run_answered(profile, schedule)

    def test_the_record_shape_today(self):
        out = self._run(ON)
        rows = {b[0]: b for b in out["boundaries"]}
        self.assertEqual(out["dispositions"][0], "asked_unanswered")
        self.assertRegex(rows["q5"][2], r"^q:q5:cv1:1:0$")

    @unittest.expectedFailure  # split-answer gap kept by design: rca-jerin-FIX-BRIEF.md decision 4
    def test_split_answer_credits_its_own_question(self):
        out = self._run(ON)
        self.assertEqual(out["dispositions"][0], "asked_answered")


class TestDemoCallLateClarification(s15._S15Case):
    """RC4: a late clarification of the LAST answer, after the Q&A invite."""

    async def _route(self, profile, window):
        agent, _, _, hooks = await self._start(profile, qna_close_window=window)
        await self._deliver(agent, hooks, INVITE, 1)
        out, _ = await self._turn(hooks, LATE_CLARIFICATION)
        state = self._state_of(agent)
        await self._stop(hooks)
        return out, state

    @staticmethod
    def _windows():
        return (
            ("judge_unclear", lambda: _qna_window({LATE_CLARIFICATION: _qna_verdict("unclear", "")})[0]),
            ("judge_question", lambda: _qna_window({LATE_CLARIFICATION: _qna_verdict(
                "question", LATE_CLARIFICATION)})[0]),
            ("judge_unavailable", lambda: _qna_window({}, fail=True)[0]),
        )

    async def test_rc4_late_clarification_is_acknowledged_not_answered(self):
        """Today (S24 OFF): every non-decline verdict reaches the "answer the
        candidate's question" instruction (the "When ..." opener is a
        question shape). S24 ON: acknowledged as a statement, never told to
        answer or to say it lacks details; the call does not close.

        Review B2 (orchestrator decision 2026-12-02): when the Q&A judge says
        QUESTION, S24 never overrides it, so that arm is answered exactly as
        with S24 OFF (``TestB2Closing`` in tests/test_m036_review_fixes.py)."""
        for label, window in self._windows():
            with self.subTest(verdict=label):
                off, _ = await self._route(PROD, window())
                self.assertIn(ANSWER_QUESTION_MARK, off)
                on, state = await self._route(ON, window())
                if label == "judge_question":
                    self.assertEqual(on, off)
                    self.assertEqual(state, "candidate_qna", "never closes earlier than today")
                    continue
                self.assertNotIn(ANSWER_QUESTION_MARK, on)
                self.assertNotIn(LACKS_DETAILS_MARK, on)
                self.assertIn("added to or corrected one of their earlier answers", on)
                self.assertEqual(state, "candidate_qna", "never closes earlier than today")

    async def test_real_questions_are_still_answered(self):
        for text in ("When is the joining date", "What I want to know is the salary",
                     "what does the role pay"):
            with self.subTest(text=text):
                agent, _, _, hooks = await self._start(ON, qna_close_window=_qna_window({})[0])
                await self._deliver(agent, hooks, INVITE, 1)
                out, _ = await self._turn(hooks, text)
                await self._stop(hooks)
                self.assertIn(ANSWER_QUESTION_MARK, out)


if __name__ == "__main__":
    unittest.main()
