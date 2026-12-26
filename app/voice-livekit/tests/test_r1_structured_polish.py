"""Structured Lexy: the polish after the confirmation run (``rulings-polish.md``, P2 to P4).

P2  A soft decline ends the topic.  After a follow-up, a short turn (at most 20 words) that says the
    candidate has nothing more ("I think I've covered what I know about that.", "That's all I know.",
    "Nothing more to add.", "I've said everything I can.", "I don't have anything else on that.") is a
    decline, like "I don't know": no further follow-up, even below the level's minimum; the topic ends
    with the answers it has (status and flags as for a decline after an answer today) and the next
    topic is asked.  Never for a first answer to a question, never on a must-have check, and never for
    a longer turn that merely contains such a phrase.
P3  A hard length limit: a model-worded follow-up, rewording or clarification of more than 30 words is
    refused (reason ``too_long``) and the move's fixed line is spoken.  30 words is still spoken.
P4  ``clarification_refusal``: a line that quotes the candidate's own hedge and asks what it means or
    depends on is accepted even with a dig-list phrase such as "how many", provided it holds none of
    tell me, describe, walk me through, talk me through, explain, example, experience, elaborate, say
    more, share.  A line with no quote is refused as before.
Q1  (review ruling, adds to P2) A soft decline fires only when the phrase OPENS the turn (after at most
    3 lead words: "I think", "honestly", "no", "yeah", "um", "well", "sorry"), at most 4 words (or 2
    content words) follow it, no take-back word follows (but, except, though, although, however, apart
    from, other than), and the judge's reading is not ``clarify`` with coverage none.  Anything else is
    judged as the answer it is.
Q2  (review ruling, adds to P4) The quoted-hedge acceptance stays strict: a quoted hedge followed by a
    second ask that digs (how long, expand on, in detail, why, how did you, how much) is refused, and a
    quote of "can" or "yes" does not let a line about something else through.

Conductor level (P2) with the neighbouring manual-clock driver (``test_r1_structured_simfixes.SRun``,
built on ``test_r1_structured_notime.NRun``) and hand-written judge readings.  Session level (P3, P4)
on the harness of ``test_r1_structured_session`` through ``test_r1_structured_simfixes.SpokenSim``: the
real ``R1StructuredInterview`` asks for the words of the owed worded move, the test offers the model
line through the session's own seam (``llm_node_stream`` with a provider, or the scripted model when the
driver speaks the move) and asserts on what Lexy finally speaks.  The whole module sits behind the SDK
``setUpModule`` guard of ``test_r1_structured_session``, so it belongs to the r1-sdk suite of
quality.yml.

Written by the independent test writer from the rulings, the confirmation report and main at
607e4a9e1 (the builder's worktree was not read).  Every test of a NEW rule fails on main; the controls
(marked "control") encode today's behaviour or a rule that stays, and pass there.

=====================================================================================================
ASSUMPTIONS.  Align with the builder here; the assertions stay.

* P2 "ends the topic": the soft-decline turn produces no worded move on the topic, the next topic's
  question is asked in the same turn, the ledger row keeps ``follow_ups`` = 1 (the one follow-up asked)
  and its ``status`` and ``flags`` equal those of the same topic where the second turn was "I don't
  know." read ``dont_know`` (main: ``declined``, no flag).  The "S-ACCEPT-DECLINE" line is not required.
* P2 judge readings for the soft decline: what the judge may say for it ("a thin answer"): an answer,
  partial, point 2 missing, with and without ``thin``.  On main either reading gets another follow-up
  at Probing and at Deep.
* P2 controls were captured on main 607e4a9e1 and are asserted as captured: (a) the soft sentence as
  the FIRST answer, read partial (thin or not), gets one worded follow-up and the topic stays open;
  (b) a must-have check (criteria with a pass rule) whose first answer "More or less." got a
  clarification: at Light the soft sentence read unclear ends the check as ``partial`` with live gate
  ``unclear`` (cap reached, next topic asked, no decline line); at Probing it gets a second
  clarification and the check stays open; (c) a 30-word answer with "that's all I know" in the middle,
  read partial, gets the next follow-up at Probing and at Deep.
* P3 counts words as both ``str.split`` and ``r1_structured_guard.speech_word_count`` do (the lines use
  plain words, so both counts agree; a self-check pins 30 and 31).  The refusal reason (``too_long``) is
  not asserted, only what is spoken.
* P3 clarification: a yes/no-shaped clarification may add no word to the recruiter's question, so a
  31-word one would need a 31-word recruiter question; the 31-word (and 30-word) clarifications here use
  the "what does ... depend on" form instead (accepted on main after "It depends.").
* P3 rewording: "I didn't understand." on a competency topic of the main interview (no strict meaning
  check there); its fixed line is "S-REWORD-FALLBACK" ("Let me ask that again. " + the question).
* P4: the candidate's answer is "More or less." on a Yes/no criteria topic (main interview, and a
  must-have check for the accepted line); the judge reads it unclear.
* Q1 cases run on a Probing competency topic after its one follow-up.  "Not a soft decline" is
  observed as: the judge's reading (partial, point 2 missing) gets a further worded follow-up, the next
  topic is not asked, and the row is not ``declined`` (main behaves so for every such turn: these pass
  there as controls).  The ``clarify`` / coverage none turn gets the conductor's rewording move
  (``WordMove.move == "reword"``), no decline.  "Honestly, that's all I know about it." is a soft
  decline (new rule: fails on main).
* Q2: "Yes, I can." is settled as a clear yes on main (S2 addendum: no hedge), so no clarification is
  wanted after it (a control pins this); the two quoted 'can' / 'yes' lines are offered after "Yes, I
  can, I think." read unclear instead, as the ruling allows.  Whatever main does with a line, the
  assertion is the ruling's.
=====================================================================================================
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from tests import test_r1_structured_conductor as cb  # noqa: E402
from tests.test_r1_core import tearDownModule  # noqa: E402,F401 - quiet logger
from tests.test_r1_structured_session import setUpModule  # noqa: E402,F401 - the SDK guard + quiet logger
from tests.test_r1_structured_session import ScriptedModel  # noqa: E402
from tests.test_r1_structured_session import topic as session_topic  # noqa: E402
from tests.test_r1_structured_simfixes import (  # noqa: E402
    CALM_ANSWER,
    CALM_Q,
    CLARIFY_FRAME,
    PROBES,
    SHIFTS_Q,
    UNCLEAR_YES_NO,
    WEEKEND_Q,
    SimFixCase,
    SpokenSim,
    SRun,
)

# =================================================================================================
# P2.  A soft decline ends the topic.
# =================================================================================================
SOFT_DECLINES = (
    "I think I've covered what I know about that.",
    "That's all I know.",
    "Nothing more to add.",
    "I've said everything I can.",
    "I don't have anything else on that.",
)
SOFT = SOFT_DECLINES[0]
THIN_PARTIAL = cb.judge(coverage="partial", missing=[2], thin=True)
SOFT_READINGS = (("thin", THIN_PARTIAL), ("partial", cb.PARTIAL))
DONT_KNOW = cb.judge("dont_know", "none")
GATE_UNCLEAR = cb.judge("answer", "partial", criteria="unclear", gate="unclear")
GATE_UNCLEAR_THIN = cb.judge("answer", "partial", criteria="unclear", gate="unclear", thin=True)
# 30 words; "that's all I know" sits in the middle (words 11 to 14).
LONG_WITH_PHRASE = ("I asked my team lead about her refund rules, and that's all I know about billing, but I "
                    "called her back the next morning to check that everything had arrived.")
LEVELS = ("probing", "deep_dive")


class SoftDeclineCase(SimFixCase):
    def competency_run(self, depth: str) -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        t, nxt = cb.topic("competency", depth, question=CALM_Q), cb.topic()
        run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
        self.assertAsked(run, t)
        return run, t, nxt

    def after_one_follow_up(self, depth: str) -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        """The topic asked, a partial first answer, and the one follow-up it gets."""
        run, t, nxt = self.competency_run(depth)
        got, raw = run.keep_turn(CALM_ANSWER, cb.PARTIAL)
        self.assertEqual(len(run.worded_on(t, raw)), 1, f"no follow-up after a partial first answer: {got}")
        self.assertFalse(run.ask_times(nxt))
        return run, t, nxt

    def decline_row(self, depth: str) -> dict[str, Any]:
        """Today's decline after an answer: the same topic, "I don't know." read ``dont_know``."""
        run, t, nxt = self.after_one_follow_up(depth)
        run.turn("I don't know.", DONT_KNOW)
        self.assertAsked(run, nxt)
        return run.row(t["id"])

    def assertSoftDeclineEnds(self, depth: str, said: str, reading: dict[str, Any]) -> None:
        expected = self.decline_row(depth)
        run, t, nxt = self.after_one_follow_up(depth)
        got, raw = run.keep_turn(said, reading)
        self.assertEqual(run.worded_on(t, raw), [], f"a further follow-up after {said!r}: {got}")
        self.assertAsked(run, nxt)
        row = run.row(t["id"])
        self.assertEqual(row["follow_ups"], 1)
        self.assertEqual(row["status"], expected["status"], "not the status of a decline after an answer")
        self.assertEqual(row.get("flags"), expected.get("flags"), "not the flags of a decline after an answer")


class TestP2SoftDeclineEndsTheTopic(SoftDeclineCase):
    def check_level(self, depth: str) -> None:
        for said in SOFT_DECLINES:
            for name, reading in SOFT_READINGS:
                with self.subTest(said=said, reading=name):
                    self.assertSoftDeclineEnds(depth, said, reading)

    def test_at_probing_a_soft_decline_after_a_follow_up_ends_the_topic(self) -> None:
        self.check_level("probing")

    def test_at_deep_a_soft_decline_after_a_follow_up_ends_the_topic_below_the_minimum_of_two(self) -> None:
        self.check_level("deep_dive")


class TestP2Controls(SoftDeclineCase):
    def test_control_the_phrases_are_short_and_the_long_answer_is_thirty_words(self) -> None:
        for said in SOFT_DECLINES:
            self.assertLessEqual(len(said.split()), 20)
        self.assertEqual(len(LONG_WITH_PHRASE.split()), 30)
        words = LONG_WITH_PHRASE.split()
        start = words.index("that's")
        self.assertEqual(words[start:start + 4], ["that's", "all", "I", "know"])
        self.assertTrue(5 <= start <= 20, "the phrase must sit in the middle of the answer")

    def test_control_the_same_sentence_as_the_first_answer_is_not_a_soft_decline(self) -> None:
        """Main: read partial (thin or not), the first answer gets one follow-up; the topic stays open."""
        for depth in LEVELS:
            for name, reading in SOFT_READINGS:
                with self.subTest(depth=depth, reading=name):
                    run, t, nxt = self.competency_run(depth)
                    got, raw = run.keep_turn(SOFT, reading)
                    self.assertEqual(len(run.worded_on(t, raw)), 1, f"no follow-up after the first answer: {got}")
                    self.assertNotIn("S-ACCEPT-DECLINE", run.lines(got))
                    self.assertFalse(run.ask_times(nxt), "the topic was left on its first answer")
                    self.assertEqual(run.row(t["id"])["follow_ups"], 1)
                    self.assertNotEqual(run.row(t["id"])["status"], "declined")

    def check_run(self, depth: str) -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        check = cb.topic("criteria", depth, question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        nxt = cb.topic()
        run = self.run_of(cb.context(checks=[check], sections=[cb.section(nxt)]))
        got, raw = run.keep_turn("More or less.", GATE_UNCLEAR)
        self.assertEqual(len(run.worded_on(check, raw)), 1, f"no clarification on the must-have check: {got}")
        return run, check, nxt

    def test_control_on_a_light_must_have_check_the_soft_sentence_changes_nothing(self) -> None:
        """Main: the one clarification was used; read unclear, the check ends partial, gate unclear."""
        run, check, nxt = self.check_run("minimal")
        got, raw = run.keep_turn(SOFT, GATE_UNCLEAR_THIN)
        self.assertEqual(run.worded_on(check, raw), [])
        self.assertNotIn("S-ACCEPT-DECLINE", run.lines(got))
        self.assertNotIn("S-GATE-END", run.lines(got))
        self.assertAsked(run, nxt)
        row = run.row(check["id"])
        self.assertEqual(row["status"], "partial")
        self.assertEqual(row["live_gate"], "unclear")
        self.assertEqual(row["follow_ups"], 1)

    def test_control_on_a_probing_must_have_check_the_soft_sentence_still_gets_the_second_clarification(self) -> None:
        run, check, nxt = self.check_run("probing")
        got, raw = run.keep_turn(SOFT, GATE_UNCLEAR_THIN)
        self.assertEqual(len(run.worded_on(check, raw)), 1, f"no second clarification: {got}")
        self.assertNotIn("S-ACCEPT-DECLINE", run.lines(got))
        self.assertFalse(run.ask_times(nxt), "the must-have check was left on the soft sentence")
        row = run.row(check["id"])
        self.assertEqual(row["follow_ups"], 2)
        self.assertNotEqual(row["status"], "declined")
        self.assertEqual(row["live_gate"], "unclear")

    def test_control_a_thirty_word_answer_containing_thats_all_i_know_still_gets_a_follow_up(self) -> None:
        for depth in LEVELS:
            with self.subTest(depth=depth):
                run, t, nxt = self.after_one_follow_up(depth)
                got, raw = run.keep_turn(LONG_WITH_PHRASE, cb.PARTIAL)
                self.assertEqual(len(run.worded_on(t, raw)), 1, f"no follow-up after the 30-word answer: {got}")
                self.assertNotIn("S-ACCEPT-DECLINE", run.lines(got))
                self.assertFalse(run.ask_times(nxt))
                self.assertEqual(run.row(t["id"])["follow_ups"], 2)


# =================================================================================================
# Q1 (review ruling).  A soft decline must not swallow a real answer.
# =================================================================================================
NOT_SOFT_DECLINES = (
    "That's all I know about Zendesk, but for Freshdesk I built the macros myself.",
    "I don't have anything else to add except that the customer renewed.",
    "Nothing more to add, the outcome was a full refund within a day.",
    "I've said everything I can about that customer, the second case was different: she wanted a refund.",
    "The customer kept saying she had nothing more to add, so I closed the ticket.",
    "The customer had nothing else to say, so I closed the ticket with a survey.",
    "I wouldn't say that's all I know, I also trained two new agents on it.",
)
STILL_SOFT_DECLINES = (
    "Honestly, that's all I know about it.",
    "I think I've covered what I know about that.",
    "Nothing more to add.",
)
ASKS_TO_REPHRASE = "That's all I know, could you rephrase what you mean by outcome?"
CLARIFY_NONE = cb.judge("clarify", "none")


class TestQ1SoftDeclineMustNotSwallowAnAnswer(SoftDeclineCase):
    def test_control_a_turn_that_goes_on_with_an_answer_is_judged_as_that_answer(self) -> None:
        for said in NOT_SOFT_DECLINES:
            with self.subTest(said=said):
                run, t, nxt = self.after_one_follow_up("probing")
                got, raw = run.keep_turn(said, cb.PARTIAL)
                self.assertEqual(len(run.worded_on(t, raw)), 1, f"no further follow-up after {said!r}: {got}")
                self.assertNotIn("S-ACCEPT-DECLINE", run.lines(got))
                self.assertFalse(run.ask_times(nxt), f"the topic was left after {said!r}")
                row = run.row(t["id"])
                self.assertNotEqual(row["status"], "declined")
                self.assertEqual(row["follow_ups"], 2)

    def test_control_a_soft_phrase_with_a_rephrase_request_read_clarify_gets_the_rewording(self) -> None:
        run, t, nxt = self.after_one_follow_up("probing")
        got, raw = run.keep_turn(ASKS_TO_REPHRASE, CLARIFY_NONE)
        worded = run.worded_on(t, raw)
        self.assertEqual([cb._attr(m, "move") for m in worded], ["reword"], f"not the rewording path: {raw}")
        self.assertNotIn("S-ACCEPT-DECLINE", run.lines(got))
        self.assertFalse(run.ask_times(nxt), "the topic was left on a request to rephrase")
        self.assertNotEqual(run.row(t["id"])["status"], "declined")

    def test_a_short_soft_phrase_after_a_lead_word_still_ends_the_topic(self) -> None:
        for said in STILL_SOFT_DECLINES:
            for name, reading in SOFT_READINGS:
                with self.subTest(said=said, reading=name):
                    self.assertSoftDeclineEnds("probing", said, reading)


# =================================================================================================
# P3 and P4 (session level): the model's line offered through the session's own seam.
# =================================================================================================
FOLLOW_UP_30 = ("What did you say to her in the first few moments of that conversation to calm her down before "
                "you started checking the problem with her card on your screen?")
FOLLOW_UP_31 = ("What did you say to her in the first few moments of that conversation to calm her down before "
                "you started checking the problem with her card on your own screen?")
CLARIFY_30 = ("What does your ability to work rotating shifts that include some weekends depend on, thinking of "
              "your family at home, your travel to the office and your other regular commitments?")
CLARIFY_31 = ("What does your ability to work rotating shifts that include some weekends depend on, thinking of "
              "your family at home, your daily travel to the office and your other regular commitments?")
REWORD_30 = ("Could you think of one real moment at work when a customer was upset with you or your team and "
             "say what you did to help that person feel calmer?")
REWORD_31 = ("Could you think of one real moment at work when a customer was upset with you or your team and "
             "say what you did to help that person feel calmer again?")
NOT_UNDERSTOOD = "I didn't understand."

HEDGE = "More or less."
HEDGE_QUOTED_LINE = "What does 'more or less' mean for how many weekend days you can work each month?"
HEDGE_EXAMPLE_LINE = "What does 'more or less' mean, can you share an example?"
NO_QUOTE_LINE = "How many weekend days can you work?"


def reword_fallback(question: str) -> str:
    return cb._import("r1_structured_lines").render("S-REWORD-FALLBACK", {"question": question})


class PolishSim(SpokenSim):
    async def reworded_after_not_understood(self, *, core: list[dict[str, Any]], line: str) -> str:
        """Reach the first topic, say "I didn't understand.", offer ``line`` as the model's rewording and
        return what Lexy speaks for it (the tail of ``SpokenSim.spoken_after``)."""
        sim = await self.reach_first_topic(core=core)
        question = core[0]["question"]
        self.model.questions = [question]
        self.model.reword_for = lambda _q: line
        self.model.word_for = lambda _said: line
        self.model.judge_for = ScriptedModel.default_judge
        held, msg_id = await self.say_to_lexy(sim, NOT_UNDERSTOOD)
        if not held:
            async def provider_stream():
                yield line

            chat_ctx = SimpleNamespace(items=[SimpleNamespace(role="user", id=msg_id, content=[NOT_UNDERSTOOD])])
            out: list[str] = []
            async for item in sim.interview.llm_node_stream(chat_ctx, lambda _messages: provider_stream()):
                out.append(item if isinstance(item, str)
                           else getattr(getattr(item, "delta", None), "content", "") or "")
            spoken = "".join(out).strip()
            self.assertTrue(spoken, "nothing was spoken for the rewording")
            return spoken
        return (await self.until_said(sim, lambda text: text.rstrip().endswith("?"), seconds=60)).strip()


class TestP3LengthLimit(PolishSim):
    def test_control_the_lines_are_thirty_and_thirty_one_words(self) -> None:
        count = cb._import("r1_structured_guard").speech_word_count
        for name, line, n in (("follow-up 30", FOLLOW_UP_30, 30), ("follow-up 31", FOLLOW_UP_31, 31),
                              ("clarification 30", CLARIFY_30, 30), ("clarification 31", CLARIFY_31, 31),
                              ("rewording 30", REWORD_30, 30), ("rewording 31", REWORD_31, 31)):
            with self.subTest(line=name):
                self.assertEqual(len(line.split()), n)
                self.assertEqual(count(line), n)
                self.assertEqual(line.count("?"), 1)
                self.assertTrue(line.endswith("?"))

    async def follow_up(self, line: str) -> str:
        core = [session_topic("competency", "probing", question=CALM_Q), session_topic()]
        return await self.spoken_after(core=core, answer=CALM_ANSWER, reading=cb.PARTIAL, line=line)

    async def test_a_31_word_follow_up_is_refused_and_the_fixed_probe_is_spoken(self) -> None:
        spoken = await self.follow_up(FOLLOW_UP_31)
        self.assertIn(spoken, PROBES, f"a 31-word follow-up was not refused: {spoken!r}")

    async def test_control_a_30_word_follow_up_is_spoken_as_worded(self) -> None:
        self.assertEqual(await self.follow_up(FOLLOW_UP_30), FOLLOW_UP_30)

    async def clarification(self, line: str) -> str:
        core = [session_topic("criteria", question=SHIFTS_Q), session_topic()]
        return await self.spoken_after(core=core, answer="It depends.", reading=UNCLEAR_YES_NO, line=line)

    async def test_a_31_word_clarification_is_refused_and_just_so_i_have_it_right_is_spoken(self) -> None:
        self.assertEqual(await self.clarification(CLARIFY_31), CLARIFY_FRAME + SHIFTS_Q)

    async def test_control_a_30_word_clarification_is_spoken_as_worded(self) -> None:
        self.assertEqual(await self.clarification(CLARIFY_30), CLARIFY_30)

    async def rewording(self, line: str) -> str:
        core = [session_topic("competency", "probing", question=CALM_Q), session_topic()]
        return await self.reworded_after_not_understood(core=core, line=line)

    async def test_a_31_word_rewording_is_refused_and_its_fixed_line_is_spoken(self) -> None:
        self.assertEqual(await self.rewording(REWORD_31), reword_fallback(CALM_Q))

    async def test_control_a_30_word_rewording_is_spoken_as_worded(self) -> None:
        self.assertEqual(await self.rewording(REWORD_30), REWORD_30)


class TestP4QuotedHedgeBeforeTheDigList(PolishSim):
    async def main_topic(self, line: str) -> str:
        core = [session_topic("criteria", question=WEEKEND_Q), session_topic()]
        return await self.spoken_after(core=core, answer=HEDGE, reading=UNCLEAR_YES_NO, line=line)

    async def test_quoting_more_or_less_and_asking_how_many_weekend_days_is_accepted(self) -> None:
        self.assertEqual(await self.main_topic(HEDGE_QUOTED_LINE), HEDGE_QUOTED_LINE)

    async def test_on_a_must_have_check_the_same_line_is_accepted(self) -> None:
        check = session_topic("criteria", question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        spoken = await self.spoken_after(core=[session_topic()], checks=(check,), answer=HEDGE,
                                         reading=cb.judge("answer", "partial", criteria="unclear", gate="unclear"),
                                         line=HEDGE_QUOTED_LINE)
        self.assertEqual(spoken, HEDGE_QUOTED_LINE)

    async def test_control_a_quoted_hedge_that_asks_to_share_an_example_is_refused(self) -> None:
        self.assertEqual(await self.main_topic(HEDGE_EXAMPLE_LINE), CLARIFY_FRAME + WEEKEND_Q)

    async def test_control_how_many_weekend_days_with_no_quote_is_still_refused(self) -> None:
        self.assertEqual(await self.main_topic(NO_QUOTE_LINE), CLARIFY_FRAME + WEEKEND_Q)


# =================================================================================================
# Q2 (review ruling).  The quoted-hedge acceptance stays strict.
# =================================================================================================
HEDGE_SECOND_ASKS = (
    "What does 'more or less' mean, how long have you worked weekends before?",
    "What does 'more or less' mean, can you expand on it in detail?",
    "What does 'more or less' mean, why would you not work some weekends?",
    "What does 'more or less' mean, how did you manage weekends at your last job?",
    "What does 'more or less' mean, how much salary would you need for weekends?",
)
PLAIN_YES = "Yes, I can."
HEDGED_YES = "Yes, I can, I think."
QUOTED_WORD_LINES = (
    "What does 'can' mean for how many years you have worked in sales?",
    "What does 'yes' mean, are you agreeing to waive the notice period?",
)


class TestQ2QuotedHedgeStaysStrict(PolishSim):
    async def test_the_quoted_hedge_line_of_the_ruling_is_still_accepted(self) -> None:
        self.assertEqual(await self.main_topic(HEDGE_QUOTED_LINE), HEDGE_QUOTED_LINE)

    async def main_topic(self, line: str, answer: str = HEDGE) -> str:
        core = [session_topic("criteria", question=WEEKEND_Q), session_topic()]
        return await self.spoken_after(core=core, answer=answer, reading=UNCLEAR_YES_NO, line=line)

    async def test_a_quoted_hedge_with_a_second_ask_that_digs_is_refused(self) -> None:
        for line in HEDGE_SECOND_ASKS:
            with self.subTest(line=line):
                self.assertEqual(await self.main_topic(line), CLARIFY_FRAME + WEEKEND_Q)

    async def test_quoting_can_or_yes_does_not_let_another_question_through(self) -> None:
        for line in QUOTED_WORD_LINES:
            with self.subTest(line=line):
                self.assertEqual(await self.main_topic(line, answer=HEDGED_YES), CLARIFY_FRAME + WEEKEND_Q)


class TestQ2PlainYesIsSettled(SimFixCase):
    def test_control_yes_i_can_read_unclear_wants_no_clarification(self) -> None:
        """Why the 'can' / 'yes' lines follow "Yes, I can, I think.": a plain "Yes, I can." is a clear
        yes (S2 addendum) and no clarification is wanted after it; the hedged one gets one."""
        for answer, wanted in ((PLAIN_YES, 0), (HEDGED_YES, 1)):
            with self.subTest(answer=answer):
                t, nxt = cb.topic("criteria", "minimal", question=WEEKEND_Q), cb.topic()
                run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
                _got, raw = run.keep_turn(answer, UNCLEAR_YES_NO)
                self.assertEqual(len(run.worded_on(t, raw)), wanted)


if __name__ == "__main__":
    unittest.main()
