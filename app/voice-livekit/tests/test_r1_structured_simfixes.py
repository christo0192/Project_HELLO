"""Structured Lexy: the fixes from the settings-matrix simulation (``rulings-sim-fixes.md``, S1 to S5).

S1  A clarification on a Yes/no criteria topic (main interview or must-have check) asks for the yes or
    the no: the model's line is spoken only when it is yes/no-shaped (an auxiliary first, or "So," /
    "Just to be clear," and an auxiliary) or asks what the answer depends on / means; anything else is
    refused and the fixed "Just so I have it right: " + the recruiter's question is spoken.  The caps
    1 / 2 / 2 hold; a competency topic's follow-ups are not touched by this rule.  (A clarification is
    triggered here by a HEDGED answer, "It's okay, I guess." / "Mostly, I think so.": under the S2
    addendum "Yeah, my English is okay for that." is a clear yes and wants none.)
S2  A clear yes or no at the start of a long answer settles EVERY Yes/no topic, whatever the judge
    said (``off_topic``, ``unclear``, coverage none): no clarification.  Addendum (orchestrator,
    2026-12-26): an opening clause with a hedge (think, guess, suppose, probably, maybe, mostly, more
    or less, depends, sometimes, ...) is NOT clear and the judge's reading stands; one with none is
    ("Yeah, my English is okay for that." is a clear yes).  A must-have check's clear no is still read
    back and must be confirmed; a hedged "Yes, I think I can." follows the judge (pass passes, unclear
    gets a clarification and no fail).
S3  The judge is shown the START of a long turn (not only its newest 1,200 characters); a long
    (40+ words) first answer the judge calls ``off_topic`` is never met with "Let's come back to the
    question." and the question again, but with a follow-up on a missing point.  A short off-topic
    turn keeps today's redirect.
S4  A model-worded follow-up that joins a second ask with ", and" + a question word or phrase ("in
    what", "how", ...) is refused (the fixed fallback is spoken).
S5  The must-have read-back quotes the answer without its final "." / "!" / "?":
    "...: 'No, I'm not able to work weekends at all'. Is that correct?".

Conductor level (S2, S3, S5 and the S1 caps and fallback) with the neighbouring manual-clock driver
(``test_r1_structured_notime.NRun``) and hand-written judge readings.  Session level (S1 and S4 model
lines) on the harness of ``test_r1_structured_session`` (``ReviewSim``): the real
``R1StructuredInterview`` asks for the words of the owed worded move and the test offers the model
line through the same seam the session uses (``llm_node_stream`` with a provider, as
``TestTheModelStreamIsGuarded`` does; or, when the move is spoken by the driver, the scripted model's
``word_for``), then asserts on what was finally spoken.  The whole module sits behind the SDK
``setUpModule`` guard of ``test_r1_structured_session`` (imported as ``test_r1_structured_proctoring``
does), so it belongs to the r1-sdk suite of quality.yml.

Written by the independent test writer from the rulings, the simulation report and main at d7bd3fad9
(the builder's worktree was not read).  Every test of a NEW rule fails on main; the controls (marked
"control") encode unchanged rules and pass there.  The three S1 acceptance cases (a yes/no-shaped
line, "what does it depend on", "what does 'more or less' mean") also pass on main, which speaks
every guarded line: they keep the new refusal from refusing the lines the ruling allows.

=====================================================================================================
ASSUMPTIONS.  Align with the builder here; the assertions stay.

* Seam for a worded move's model text (main): the conductor hands the session a ``WordMove`` (kind
  "worded"); the session asks the model, passes the text through its checks (``_st_guarded``,
  ``_st_not_said_before``) and speaks it, or speaks ``_fallback_text(move.fallback)``.  A yes/no
  clarification may get its own purpose (main uses "follow_up"); the tests never read the purpose of
  a criteria topic's worded move, only that it is "worded", what is spoken, and the counts.
* The clarification's fixed fallback is carried on the move as ``.fallback`` (a ``SayLine`` with the
  question as a slot, for example ``S-CLARIFY-YES-NO``, or a ``SayText``); the pure tests render it
  with ``r1_structured_lines.render(line_id, values, variant=...)`` (a ``SayText``: its text) and
  compare the spoken words: "Just so I have it right: " + the recruiter's question exactly as typed.
* "Retry once" (S4): the offered line is offered again on any retry (the provider and the scripted
  model's ``word_for`` always return it), so a refused line ends in the fixed fallback whatever the
  number of retries.
* S2 "criteria yes / no" is observed as: no worded move on the topic, the topic ``covered`` with 0
  ``follow_ups``, no redirect, and the next topic asked (the ledger carries no criteria reading).
* S3: what the judge is shown is ``Conductor.call_for(text).messages`` (``judge_messages``); the test
  reads every string in those messages (JSON user content decoded).  "Long" = 40+ words; the long
  answers here are about 700 words, the short one 6.
* S5: the read-back is the conductor's ``SayLine("S-CONFIRM-HEARD", (("heard", ...),))`` rendered by
  ``r1_structured_lines.render``; the final mark may be dropped in the conductor or in the line.
* The caps' count is ``follow_ups`` in the ledger row (unchanged key) AND the number of worded moves on
  the topic.
=====================================================================================================
"""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from tests import test_r1_structured_conductor as cb  # noqa: E402
from tests import test_r1_structured_notime as nt  # noqa: E402
from tests.test_r1_core import tearDownModule  # noqa: E402,F401 - quiet logger
from tests.test_r1_structured_session import setUpModule  # noqa: E402,F401 - the SDK guard + quiet logger
from tests.test_r1_structured_session import ReviewSim, ScriptedModel  # noqa: E402
from tests.test_r1_structured_session import topic as session_topic  # noqa: E402

# ---- the spec's sentences (rulings S1 to S5, the simulation transcripts) ----------------------------
ENGLISH_Q = "Are you comfortable writing to customers in English for a full shift?"
SHIFTS_Q = "Are you able to work rotating shifts that include some weekends?"
WEEKEND_Q = "Are you able to work at least two weekend days every month?"
CLARIFY_FRAME = "Just so I have it right: "
DIG_LINE = "What was the longest stretch you've spent writing to customers in English during a single shift?"
YES_NO_LINE = "So, can you write to customers in English for a full shift?"
DEPENDS_LINE = "What does your availability for rotating shifts with some weekends depend on?"
MEANS_LINE = "What does 'more or less' mean for your weekend availability in a typical month?"
GATE_DIG_LINE = "How often have you worked weekends in your past jobs?"
TWO_ASKS_LINE = "Which ticketing software did you use, and in what way?"
ONE_ASK_LINE = "What did you say or do to calm her down?"
PROBES = {"Could you tell me a little more about that?", "Can you give me a specific example?"}
REDIRECT = "S-REDIRECT"  # "Let's come back to the question."

CALM_Q = "Can you tell me about a time you calmed down an upset customer?"
CALM_ANSWER = ("She was angry about a double charge on her card, so I listened, checked the payment log and "
               "refunded the extra charge while she waited on the line.")

# 400 words of other talk (nothing in it is a stop, repeat or thinking request).
_OTHER = ("Before this job I worked at a bakery near the station, where I learned to bake bread early in the "
          "morning with my uncle and his two friends from the market. ")
_SHOP = ("We also ran a small stall on Sundays, selling cakes and biscuits to families walking back from the "
         "park, and my cousin kept the accounts in a green notebook. ")


def words_of(n: int, *parts: str) -> str:
    """Exactly ``n`` words cycled from ``parts``."""
    pool = " ".join(parts).split()
    out = [pool[i % len(pool)] for i in range(n)]
    return " ".join(out).rstrip(",") + "."


OTHER_TALK_400 = words_of(400, _OTHER, _SHOP)
RAMBLE_YES = "Yes, absolutely, I can work rotating shifts with some weekends. " + OTHER_TALK_400
RAMBLE_NO = "No, I can't work rotating shifts that include weekends. " + OTHER_TALK_400
UNCLEAR_YES = "Yeah, I think I can manage that."
# Ruling S2 (addendum): an opening with a hedge is not clear; one with none is.
PLAIN_OKAY = "Yeah, my English is okay for that."  # no hedge: a clear yes
HEDGED_OKAY = "It's okay, I guess."  # hedged: a clarification can be wanted
HEDGED_MOSTLY = "Mostly, I think so."
GATE_NO = "No, I'm not able to work weekends at all."
GATE_NO_RAMBLE = GATE_NO + " I look after my father on weekends. " + OTHER_TALK_400

# S3: a 700-word competency answer whose first words cover the points, then four minutes of other talk.
FIRST_CONTACT_Q = "Tell me about a time you solved a customer's problem on the first contact."
FIRST_CONTACT_POINTS = ("1. Names the customer's problem. 2. Says what they did to fix it. "
                        "3. Says the outcome for the customer.")
HEAD_60 = ("A customer wrote to us because her refund had failed three times in one week and she was close to "
           "closing her account. I checked the payment log myself and saw her bank was rejecting the card, so I "
           "offered to send the refund to her wallet instead and did it while she was still on the chat with "
           "me. She had the money within ten minutes and kept her account.")
FIRST_WORDS = "A customer wrote to us because her refund had failed three times in one week"
_TAIL_A = ("Outside work I like long train journeys, and last winter I took one across the hills with my "
           "brother, who talked the whole way about football and the old radio he was repairing at home. ")
_TAIL_B = ("Our office also moved twice that year, first to a building beside the river and then to one with "
           "a rooftop garden, where the plants were looked after by a retired gardener on Thursdays. ")
LONG_700 = HEAD_60 + " " + words_of(700 - len(HEAD_60.split()), _TAIL_A, _TAIL_B)
LAST_WORDS = " ".join(LONG_700.rstrip(".").split()[-12:])
LONG_OFF_TOPIC_700 = words_of(700, _TAIL_A, _TAIL_B)
SHORT_OFF_TOPIC = "Sorry, what time is it there?"

# The judge readings the simulation recorded (rulings D2, D3).
OFF_TOPIC_YES_NO = cb.judge("off_topic", "none", missing=[1], criteria="unclear")
UNCLEAR_YES_NO = cb.judge("answer", "partial", criteria="unclear")
OFF_TOPIC_3 = cb.judge("off_topic", "none", missing=[1, 2, 3])


# =================================================================================================
# Conductor level: the neighbouring driver, keeping the raw actions too.
# =================================================================================================
class SRun(nt.NRun):
    """``NRun`` (the conductor as the session builds it, manual clock) that also keeps every raw
    action, for a worded move's focus and fallback and a line's values."""

    def __init__(self, ctx: dict[str, Any], **kwargs: Any) -> None:
        super().__init__(ctx, **kwargs)
        self.raw: list[Any] = []

    def _keep(self, moves: Any) -> list[cb.M]:
        if moves is not None:
            self.raw.extend(moves if isinstance(moves, (list, tuple)) else [moves])
        return super()._keep(moves)

    def keep_turn(self, text: str, j: dict[str, Any] | None) -> tuple[list[cb.M], list[Any]]:
        """One committed turn: (normalised moves, raw actions)."""
        before = len(self.raw)
        got = self.turn(text, j)
        return got, self.raw[before:]

    def worded_on(self, t: dict[str, Any], raw: list[Any] | None = None) -> list[Any]:
        return [m for m in (self.raw if raw is None else raw)
                if cb._attr(m, "kind") == "worded" and cb._attr(m, "topic_id", "topic") == t["id"]]


def spoken_of(action: Any) -> str:
    """What the session speaks for a fixed action (a ``SayLine`` or a ``SayText``)."""
    lines = cb._import("r1_structured_lines")
    line_id = cb._attr(action, "line_id", "line")
    if line_id:
        values = getattr(action, "values", None) or ()
        variant = getattr(action, "variant", 0) or 0
        return lines.render(line_id, dict(values), variant=variant)
    return str(cb._attr(action, "text") or "")


def strings_in(messages: Any) -> list[str]:
    """Every string a model call carries: each message's content and, for JSON content, every
    string value inside it."""
    found: list[str] = []

    def walk(value: Any) -> None:
        if isinstance(value, str):
            found.append(value)
        elif isinstance(value, dict):
            for item in value.values():
                walk(item)
        elif isinstance(value, (list, tuple)):
            for item in value:
                walk(item)

    for message in messages or ():
        content = message.get("content") if isinstance(message, dict) else getattr(message, "content", None)
        walk(content)
        if isinstance(content, str):
            try:
                walk(json.loads(content))
            except ValueError:
                pass
    return found


class SimFixCase(unittest.TestCase):
    def run_of(self, ctx: dict[str, Any]) -> SRun:
        run = SRun(ctx)
        run.start()
        return run

    def assertAsked(self, run: SRun, t: dict[str, Any]) -> None:
        self.assertTrue(run.ask_times(t), f"topic {t['title']!r} was never asked; lines: {run.lines()}")


# =================================================================================================
# S1 (conductor level).  The clarification's fixed fallback, and the caps.
# =================================================================================================
class TestS1ClarificationFallbackAndCaps(SimFixCase):
    def test_the_fallback_of_a_yes_no_clarification_is_just_so_i_have_it_right_and_the_question(self) -> None:
        """S1: refused, unavailable or late, the clarification falls back to the fixed frame and the
        recruiter's question exactly as written; on the second clarification the same fallback."""
        t, nxt = cb.topic("criteria", "deep_dive", question=ENGLISH_Q), cb.topic()
        run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
        expected = CLARIFY_FRAME + ENGLISH_Q
        for n, answer in enumerate((HEDGED_OKAY, HEDGED_MOSTLY), start=1):
            with self.subTest(clarification=n):
                _got, raw = run.keep_turn(answer, UNCLEAR_YES_NO)
                worded = run.worded_on(t, raw)
                self.assertEqual(len(worded), 1, f"no clarification after {answer!r}: {raw}")
                fallback = getattr(worded[0], "fallback", None)
                self.assertIsNotNone(fallback, "the clarification carries no fixed fallback")
                self.assertEqual(spoken_of(fallback), expected)

    def test_a_must_have_checks_clarification_falls_back_the_same_way(self) -> None:
        check = cb.topic("criteria", "minimal", question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        run = self.run_of(cb.context(checks=[check], sections=[cb.section(cb.topic())]))
        _got, raw = run.keep_turn("More or less.", cb.judge("answer", "partial", criteria="unclear", gate="unclear"))
        worded = run.worded_on(check, raw)
        self.assertEqual(len(worded), 1, f"no clarification on the must-have check: {raw}")
        self.assertEqual(spoken_of(worded[0].fallback), CLARIFY_FRAME + WEEKEND_Q)

    def test_control_a_competency_follow_up_keeps_its_neutral_probe_fallback(self) -> None:
        t = cb.topic("competency", "probing", question=CALM_Q)
        run = self.run_of(cb.context(sections=[cb.section(t, cb.topic())]))
        _got, raw = run.keep_turn(CALM_ANSWER, cb.PARTIAL)
        worded = run.worded_on(t, raw)
        self.assertEqual(len(worded), 1)
        self.assertIn(spoken_of(worded[0].fallback), PROBES)

    def test_control_the_caps_stay_one_two_two(self) -> None:
        for depth, cap in (("minimal", 1), ("probing", 2), ("deep_dive", 2)):
            with self.subTest(depth=depth):
                t, nxt = cb.topic("criteria", depth, question=SHIFTS_Q), cb.topic()
                run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
                run.answer_topic(t, UNCLEAR_YES_NO, text="It depends.")
                self.assertEqual(len(run.worded_on(t)), cap)
                self.assertEqual(run.row(t["id"])["follow_ups"], cap)
                self.assertAsked(run, nxt)


# =================================================================================================
# S2.  A clear yes or no at the start of a long answer settles a yes/no topic.
# =================================================================================================
class TestS2ClearOpeningSettlesEveryYesNoTopic(SimFixCase):
    DEPTHS = ("minimal", "probing", "deep_dive")

    def settle(self, depth: str, text: str, reading: dict[str, Any]) -> None:
        t, nxt = cb.topic("criteria", depth, question=SHIFTS_Q), cb.topic()
        run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
        got = run.turn(text, reading)
        self.assertEqual(run.worded_on(t), [], f"a clarification after a clear opening: {got}")
        self.assertNotIn(REDIRECT, run.lines(got))
        self.assertAsked(run, nxt)
        row = run.row(t["id"])
        self.assertEqual(row["status"], "covered")
        self.assertEqual(row["follow_ups"], 0)
        self.assertEqual(row["holds"], 0)

    def test_a_clear_yes_then_400_words_read_off_topic_ends_the_topic_with_no_clarification(self) -> None:
        for depth in self.DEPTHS:
            with self.subTest(depth=depth):
                self.settle(depth, RAMBLE_YES, OFF_TOPIC_YES_NO)

    def test_a_clear_yes_then_400_words_read_unclear_ends_the_topic_with_no_clarification(self) -> None:
        """'whatever the judge said': an answer reading with criteria unclear too."""
        for depth in self.DEPTHS:
            with self.subTest(depth=depth):
                self.settle(depth, RAMBLE_YES, UNCLEAR_YES_NO)

    def test_a_clear_no_then_400_words_ends_the_topic_with_no_clarification(self) -> None:
        for depth in self.DEPTHS:
            for name, reading in (("off_topic", OFF_TOPIC_YES_NO), ("unclear", UNCLEAR_YES_NO)):
                with self.subTest(depth=depth, reading=name):
                    self.settle(depth, RAMBLE_NO, reading)

    def test_a_plain_yeah_with_no_hedge_read_unclear_ends_the_topic_with_no_clarification(self) -> None:
        """S2 addendum: "Yeah, my English is okay for that." has no hedge: a clear yes, whatever the
        judge said."""
        for depth in self.DEPTHS:
            with self.subTest(depth=depth):
                self.settle(depth, PLAIN_OKAY, UNCLEAR_YES_NO)

    def assertClarified(self, depth: str, text: str, reading: dict[str, Any]) -> None:
        t, nxt = cb.topic("criteria", depth, question=SHIFTS_Q), cb.topic()
        run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
        run.turn(text, reading)
        self.assertEqual(len(run.worded_on(t)), 1, f"no clarification after {text!r}: {run.lines()}")
        self.assertFalse(run.ask_times(nxt), f"the topic was left on the hedged answer {text!r}")

    def test_control_a_hedged_opening_read_unclear_gets_a_clarification(self) -> None:
        """S2 addendum: a hedge in the opening clause ("think", "probably") is not clear: the judge's
        unclear reading stands."""
        for text in ("Yes, I think so.", "Probably, yes.", "No, not really, I think."):
            for depth in self.DEPTHS:
                with self.subTest(text=text, depth=depth):
                    self.assertClarified(depth, text, UNCLEAR_YES_NO)

    def check_run(self) -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        check = cb.topic("criteria", "minimal", question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        nxt = cb.topic()
        return self.run_of(cb.context(checks=[check], sections=[cb.section(nxt)])), check, nxt

    def test_control_a_must_have_checks_hedged_yes_read_pass_still_passes(self) -> None:
        run, check, nxt = self.check_run()
        got = run.turn("Yes, I think I can.", cb.judge("answer", "covered", criteria="yes", gate="pass"))
        self.assertEqual(run.worded_on(check), [], f"a clarification after a pass reading: {got}")
        self.assertNotIn("S-CONFIRM-HEARD", run.lines(got))
        self.assertNotIn("S-GATE-END", run.lines(got))
        self.assertAsked(run, nxt)
        self.assertEqual(run.row(check["id"])["live_gate"], "pass")

    def test_control_a_must_have_checks_hedged_yes_read_unclear_gets_a_clarification_and_no_fail(self) -> None:
        run, check, nxt = self.check_run()
        got = run.turn("Yes, I think I can.", cb.judge("answer", "partial", criteria="unclear", gate="unclear"))
        self.assertEqual(len(run.worded_on(check)), 1, f"no clarification on the must-have check: {got}")
        self.assertNotIn("S-CONFIRM-HEARD", run.lines(got))
        self.assertNotIn("S-GATE-END", run.lines(got))
        self.assertIsNone(run.ended)
        self.assertFalse(run.ask_times(nxt))
        self.assertNotEqual(run.row(check["id"])["live_gate"], "fail")

    def test_control_yeah_i_think_i_can_manage_that_still_gets_a_clarification(self) -> None:
        for depth in self.DEPTHS:
            with self.subTest(depth=depth):
                t, nxt = cb.topic("criteria", depth, question=SHIFTS_Q), cb.topic()
                run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
                run.turn(UNCLEAR_YES, UNCLEAR_YES_NO)
                self.assertEqual(len(run.worded_on(t)), 1, f"no clarification: {run.lines()}")
                self.assertFalse(run.ask_times(nxt), "the topic was left on an unclear answer")

    def test_control_a_must_have_checks_clear_no_is_read_back_and_needs_the_confirmation(self) -> None:
        check = cb.topic("criteria", "minimal", question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        nxt = cb.topic()
        run = self.run_of(cb.context(checks=[check], sections=[cb.section(nxt)]))
        got = run.turn(GATE_NO_RAMBLE, cb.judge("off_topic", "none", missing=[1], criteria="unclear", gate="unclear"))
        self.assertEqual(run.lines(got).count("S-CONFIRM-HEARD"), 1, f"no read-back: {run.lines(got)}")
        self.assertNotIn("S-GATE-END", run.lines(got), "the gate failed before the confirmation")
        self.assertIsNone(run.ended)
        got = run.turn("Yes.", None)
        self.assertIn("S-GATE-END", run.lines(got), f"the confirmed no did not end the gate: {run.lines(got)}")


# =================================================================================================
# S3.  The judge sees the start of a long answer; a long first answer is never redirected.
# =================================================================================================
class TestS3LongAnswers(SimFixCase):
    def competency(self, depth: str = "probing") -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        t = cb.topic("competency", depth, question=FIRST_CONTACT_Q, requirements=FIRST_CONTACT_POINTS)
        nxt = cb.topic()
        run = self.run_of(cb.context(sections=[cb.section(t, nxt)]))
        self.assertAsked(run, t)
        return run, t, nxt

    def test_the_long_answer_is_long(self) -> None:
        self.assertEqual(len(LONG_700.split()), 700)
        self.assertEqual(len(LONG_OFF_TOPIC_700.split()), 700)
        self.assertGreater(len(LONG_700), 3 * 1200, "the answer must be far longer than the old 1,200-character tail")
        self.assertNotIn(FIRST_WORDS, LONG_700[len(HEAD_60):])

    def test_the_judge_is_shown_the_first_words_of_a_700_word_answer(self) -> None:
        run, _t, _nxt = self.competency()
        request = run.c.call_for(LONG_700)
        self.assertIsNotNone(request, "no judge call for an answer")
        self.assertEqual(getattr(request, "kind", "judge"), "judge")
        shown = strings_in(request.messages)
        self.assertTrue(any(FIRST_WORDS in s for s in shown),
                        "the judge was not shown the start of the answer (where the points were covered)")
        self.assertTrue(any(LAST_WORDS in s for s in shown), "the judge was not shown the end of the answer")

    def test_a_fake_judge_reading_what_it_is_shown_leads_to_no_come_back_to_the_question(self) -> None:
        """The fake judge reads like the real one: it sees the covered points only if the start of the
        answer is in its input, otherwise the wandering tail is all it has (off topic)."""
        run, t, _nxt = self.competency()
        request = run.c.call_for(LONG_700)
        shown = strings_in(request.messages)
        reading = cb.COVERED if any(FIRST_WORDS in s for s in shown) else OFF_TOPIC_3
        got = run.turn(LONG_700, reading)
        self.assertNotIn(REDIRECT, run.lines(got), "an answered question was met with 'Let's come back to the question.'")
        self.assertFalse([m for m in got if m.kind == "ta" and m.text and t["question"] in m.text],
                         "the answered question was asked again")

    def test_a_long_first_answer_read_off_topic_gets_a_follow_up_on_a_missing_point(self) -> None:
        for depth in ("minimal", "probing"):
            with self.subTest(depth=depth):
                run, t, _nxt = self.competency(depth)
                got, raw = run.keep_turn(LONG_OFF_TOPIC_700, OFF_TOPIC_3)
                self.assertNotIn(REDIRECT, run.lines(got), f"redirected: {run.lines(got)}")
                self.assertFalse([m for m in got if m.kind == "ta" and m.text and t["question"] in m.text],
                                 "the question was repeated instead of a follow-up")
                worded = run.worded_on(t, raw)
                self.assertEqual(len(worded), 1, f"no follow-up after a long first answer: {raw}")
                focus = tuple(getattr(worded[0], "focus", ()) or ())
                self.assertTrue(focus and set(focus) <= {1, 2, 3}, f"the follow-up is not on a missing point: {focus}")
                row = run.row(t["id"])
                self.assertEqual(row["holds"], 0)
                self.assertEqual(row["follow_ups"], 1)

    def test_control_a_short_off_topic_turn_still_gets_the_redirect(self) -> None:
        run, t, _nxt = self.competency()
        got = run.turn(SHORT_OFF_TOPIC, cb.judge("off_topic", "none", missing=[1, 2, 3]))
        self.assertEqual(run.lines(got)[:1], [REDIRECT], f"today's redirect is gone: {run.lines(got)}")
        self.assertTrue([m for m in got if m.text and t["question"] in m.text], "the question was not restated")
        self.assertEqual(run.worded_on(t), [])


# =================================================================================================
# S5.  The read-back drops the answer's final mark.
# =================================================================================================
class TestS5ReadBackPunctuation(SimFixCase):
    def read_back(self, answer: str, reading: dict[str, Any]) -> str:
        check = cb.topic("criteria", "minimal", question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        run = self.run_of(cb.context(checks=[check], sections=[cb.section(cb.topic())]))
        _got, raw = run.keep_turn(answer, reading)
        heard = [m for m in raw if cb._attr(m, "line_id", "line") == "S-CONFIRM-HEARD"]
        self.assertEqual(len(heard), 1, f"no read-back: {raw}")
        return spoken_of(heard[0])

    def test_a_full_stop_is_not_quoted(self) -> None:
        for name, reading in (
            ("judge heard", cb.judge("answer", "covered", criteria="no", gate="fail", heard=GATE_NO)),
            ("clear opening", cb.judge("off_topic", "none", missing=[1], criteria="unclear", gate="unclear")),
        ):
            with self.subTest(path=name):
                text = self.read_back(GATE_NO, reading)
                self.assertIn("at all'. Is that correct?", text)
                self.assertNotIn(".'.", text)
                self.assertIn("'No, I'm not able to work weekends at all'", text)

    def test_an_exclamation_or_question_mark_is_not_quoted(self) -> None:
        for answer, end in (("No, I can't work any weekends at all!", "at all'. Is that correct?"),
                            ("No, weekends are not possible for me?", "for me'. Is that correct?")):
            with self.subTest(answer=answer):
                reading = cb.judge("answer", "covered", criteria="no", gate="fail", heard=answer)
                text = self.read_back(answer, reading)
                self.assertIn(end, text)
                self.assertNotIn("!'.", text)
                self.assertNotIn("?'.", text)


# =================================================================================================
# S1 and S4 (session level): the model's line offered through the session's own seam.
# =================================================================================================
class SpokenSim(ReviewSim):
    async def spoken_after(self, *, core: list[dict[str, Any]], answer: str, reading: dict[str, Any], line: str,
                           checks: tuple = ()) -> str:
        """Reach the first topic, answer ``answer`` (the judge reads ``reading``), offer ``line`` as the
        model's words for the worded move that follows, and return what Lexy speaks for it."""
        sim = await self.reach_first_topic(core=core, checks=checks)
        self.model.judge_for = lambda said: dict(reading) if said == answer else ScriptedModel.default_judge(said)
        self.model.word_for = lambda _said: line
        held, msg_id = await self.say_to_lexy(sim, answer)
        if not held:
            # A prepared reply: the SDK asks ``llm_node_stream`` for its words (the model's line).
            async def provider_stream():
                yield line

            chat_ctx = SimpleNamespace(items=[SimpleNamespace(role="user", id=msg_id, content=[answer])])
            out: list[str] = []
            async for item in sim.interview.llm_node_stream(chat_ctx, lambda _messages: provider_stream()):
                out.append(item if isinstance(item, str)
                           else getattr(getattr(item, "delta", None), "content", "") or "")
            spoken = "".join(out).strip()
            self.assertTrue(spoken, "nothing was spoken for the worded move")
            return spoken
        # Spoken by the driver: the scripted model's ``word_for`` gives the same line.
        return (await self.until_said(sim, lambda text: text.rstrip().endswith("?"), seconds=60)).strip()


class TestS1YesNoClarificationWording(SpokenSim):
    async def test_a_clarification_that_digs_for_depth_is_refused_and_the_fixed_frame_is_spoken(self) -> None:
        core = [session_topic("criteria", "deep_dive", question=ENGLISH_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer=HEDGED_OKAY,
                                         reading=UNCLEAR_YES_NO, line=DIG_LINE)
        self.assertEqual(spoken, CLARIFY_FRAME + ENGLISH_Q)

    async def test_a_yes_no_shaped_clarification_is_accepted(self) -> None:
        core = [session_topic("criteria", "deep_dive", question=ENGLISH_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer=HEDGED_OKAY,
                                         reading=UNCLEAR_YES_NO, line=YES_NO_LINE)
        self.assertEqual(spoken, YES_NO_LINE)

    async def test_after_it_depends_asking_what_it_depends_on_is_accepted(self) -> None:
        core = [session_topic("criteria", question=SHIFTS_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer="It depends.", reading=UNCLEAR_YES_NO, line=DEPENDS_LINE)
        self.assertEqual(spoken, DEPENDS_LINE)

    async def test_asking_what_the_candidates_hedge_means_is_accepted(self) -> None:
        core = [session_topic("criteria", question=WEEKEND_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer="More or less.", reading=UNCLEAR_YES_NO, line=MEANS_LINE)
        self.assertEqual(spoken, MEANS_LINE)

    async def test_a_must_have_checks_clarification_that_digs_is_refused_too(self) -> None:
        check = session_topic("criteria", question=WEEKEND_Q, pass_rule="Works two weekend days a month.")
        spoken = await self.spoken_after(
            core=[session_topic()], checks=(check,), answer="More or less.",
            reading=cb.judge("answer", "partial", criteria="unclear", gate="unclear"), line=GATE_DIG_LINE)
        self.assertEqual(spoken, CLARIFY_FRAME + WEEKEND_Q)

    async def test_control_a_competency_follow_up_that_digs_is_spoken_as_worded(self) -> None:
        core = [session_topic("competency", "probing", question=CALM_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer=CALM_ANSWER, reading=cb.PARTIAL, line=DIG_LINE)
        self.assertEqual(spoken, DIG_LINE)


class TestS4NoFollowUpWithTwoAsks(SpokenSim):
    async def test_a_follow_up_joining_a_second_ask_with_and_in_what_is_refused(self) -> None:
        core = [session_topic("competency", "probing", question=CALM_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer=CALM_ANSWER, reading=cb.PARTIAL, line=TWO_ASKS_LINE)
        self.assertNotIn("in what way", spoken.lower())
        self.assertIn(spoken, PROBES, f"the refused line did not end in the fixed fallback: {spoken!r}")

    async def test_control_say_or_do_is_one_ask_and_is_accepted(self) -> None:
        core = [session_topic("competency", "probing", question=CALM_Q), session_topic()]
        spoken = await self.spoken_after(core=core, answer=CALM_ANSWER, reading=cb.PARTIAL, line=ONE_ASK_LINE)
        self.assertEqual(spoken, ONE_ASK_LINE)


# =================================================================================================
# The adversarial review's rulings (``review-simfixes.md``), R1 to R6.
# =================================================================================================
OTHER_TALK_70 = words_of(70, _OTHER, _SHOP)
RELOCATE_Q = "Are you able to relocate to Bengaluru for this role?"
JOIN_Q = "Can you join within the next two months?"
GATE_OFF_TOPIC = cb.judge("off_topic", "none", missing=[1], criteria="unclear", gate="unclear")
# R2 control: the clear yes, then other talk in which "but" first appears at word 66 (after word 60).
RAMBLE_YES_LATE_BUT = ("Yes, absolutely, I can work rotating shifts with some weekends. " + words_of(55, _OTHER, _SHOP)
                       + " But the parking there was hard to find most days. " + words_of(330, _SHOP, _OTHER))


class ReviewRulingCase(SimFixCase):
    def yes_no_run(self, depth: str = "minimal", question: str = SHIFTS_Q) -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        t, nxt = cb.topic("criteria", depth, question=question), cb.topic()
        return self.run_of(cb.context(sections=[cb.section(t, nxt)])), t, nxt

    def check_run(self, question: str) -> tuple[SRun, dict[str, Any], dict[str, Any]]:
        check = cb.topic("criteria", "minimal", question=question, pass_rule="Must meet this to go on.")
        nxt = cb.topic()
        return self.run_of(cb.context(checks=[check], sections=[cb.section(nxt)])), check, nxt

    def assertOneClarification(self, run: SRun, t: dict[str, Any], nxt: dict[str, Any], got: list[cb.M],
                               said: str) -> None:
        self.assertEqual(len(run.worded_on(t)), 1, f"not one clarification after {said[:40]!r}: {run.lines()}")
        self.assertNotIn(REDIRECT, run.lines(got), f"'Let's come back to the question.' after {said[:40]!r}")
        self.assertFalse(run.ask_times(nxt), f"the topic was left after {said[:40]!r}")

    def assertSettled(self, depth: str, text: str, reading: dict[str, Any]) -> None:
        run, t, nxt = self.yes_no_run(depth)
        got = run.turn(text, reading)
        self.assertEqual(run.worded_on(t), [], f"a clarification after the clear {text[:40]!r}: {got}")
        self.assertNotIn(REDIRECT, run.lines(got))
        self.assertAsked(run, nxt)
        self.assertEqual(run.row(t["id"])["status"], "covered")
        self.assertEqual(run.row(t["id"])["follow_ups"], 0)


class TestR1HedgedLeadReadOffTopic(ReviewRulingCase):
    def test_a_hedged_yes_read_off_topic_on_a_main_topic_gets_a_clarification_not_a_redirect(self) -> None:
        text = UNCLEAR_YES + " " + OTHER_TALK_70
        for depth in ("minimal", "deep_dive"):
            with self.subTest(depth=depth):
                run, t, nxt = self.yes_no_run(depth)
                got = run.turn(text, OFF_TOPIC_YES_NO)
                self.assertOneClarification(run, t, nxt, got, text)

    def test_a_hedged_yes_read_off_topic_on_a_must_have_gets_a_clarification_and_no_gate(self) -> None:
        text = UNCLEAR_YES + " " + OTHER_TALK_70
        run, check, nxt = self.check_run(WEEKEND_Q)
        got = run.turn(text, GATE_OFF_TOPIC)
        self.assertOneClarification(run, check, nxt, got, text)
        self.assertNotIn("S-CONFIRM-HEARD", run.lines(got))
        self.assertNotIn("S-GATE-END", run.lines(got))
        self.assertNotIn(run.row(check["id"])["live_gate"], ("pass", "fail"))

    def test_a_hedged_no_read_off_topic_on_a_must_have_gets_a_clarification_and_no_read_back_yet(self) -> None:
        text = "No, I don't think so. " + OTHER_TALK_70
        run, check, nxt = self.check_run(WEEKEND_Q)
        got = run.turn(text, GATE_OFF_TOPIC)
        self.assertOneClarification(run, check, nxt, got, text)
        self.assertNotIn("S-CONFIRM-HEARD", run.lines(got))
        self.assertNotIn("S-GATE-END", run.lines(got))

    def test_control_couldnt_is_no_hedge_a_clear_no_read_off_topic_is_read_back(self) -> None:
        run, check, _nxt = self.check_run(RELOCATE_Q)
        got, raw = run.keep_turn("No, I couldn't relocate. " + OTHER_TALK_70, GATE_OFF_TOPIC)
        self.assertEqual(run.lines(got).count("S-CONFIRM-HEARD"), 1, f"no read-back: {run.lines(got)}")
        self.assertEqual(run.worded_on(check), [])
        heard = next(m for m in raw if cb._attr(m, "line_id", "line") == "S-CONFIRM-HEARD")
        self.assertIn("No, I couldn't relocate", spoken_of(heard))

    def test_control_may_is_no_hedge_a_clear_yes_read_off_topic_passes(self) -> None:
        run, check, nxt = self.check_run(JOIN_Q)
        got = run.turn("Yes, I can join in May. " + OTHER_TALK_70, GATE_OFF_TOPIC)
        self.assertEqual(run.worded_on(check), [], f"a clarification after a clear yes: {got}")
        self.assertNotIn("S-CONFIRM-HEARD", run.lines(got))
        self.assertNotIn(REDIRECT, run.lines(got))
        self.assertAsked(run, nxt)
        self.assertEqual(run.row(check["id"])["live_gate"], "pass")


class TestR2TakenBackYes(ReviewRulingCase):
    def test_a_yes_the_next_sentence_takes_back_gets_one_clarification(self) -> None:
        """Pass on main by nature (main never settles an answer reading by its opening); they keep the
        S2 opening rule from settling a yes that is taken back."""
        for text in ("Yes, I can work weekends. But not Sundays, I look after my mother then.",
                     "Yes, I can. Although not on Sundays, my family needs me."):
            for depth in ("minimal", "deep_dive"):
                with self.subTest(text=text, depth=depth):
                    run, t, nxt = self.yes_no_run(depth)
                    got = run.turn(text, UNCLEAR_YES_NO)
                    self.assertOneClarification(run, t, nxt, got, text)

    def test_a_but_after_word_60_does_not_take_back_the_clear_yes(self) -> None:
        words = RAMBLE_YES_LATE_BUT.split()
        first_but = next(i for i, w in enumerate(words, start=1) if w.strip(".,").lower() == "but")
        self.assertGreater(first_but, 60, "the scenario needs its first 'but' after word 60")
        for name, reading in (("off_topic", OFF_TOPIC_YES_NO), ("unclear", UNCLEAR_YES_NO)):
            for depth in ("minimal", "deep_dive"):
                with self.subTest(reading=name, depth=depth):
                    self.assertSettled(depth, RAMBLE_YES_LATE_BUT, reading)


class TestR3Hedges(ReviewRulingCase):
    def test_kind_of_and_sort_of_as_the_answer_are_not_clear(self) -> None:
        for text in ("Yeah, kind of.", "Sort of, yes."):
            for name, reading, said in (("unclear", UNCLEAR_YES_NO, text),
                                        ("off_topic", OFF_TOPIC_YES_NO, text + " " + OTHER_TALK_70)):
                with self.subTest(text=text, reading=name):
                    run, t, nxt = self.yes_no_run()
                    got = run.turn(said, reading)
                    self.assertOneClarification(run, t, nxt, got, said)

    def test_kind_of_and_sort_of_inside_a_plain_yes_are_a_clear_yes(self) -> None:
        for text in ("Yes, I have done this kind of work for two years.", "Yes, any sort of shift is fine."):
            for depth in ("minimal", "deep_dive"):
                with self.subTest(text=text, depth=depth):
                    self.assertSettled(depth, text, UNCLEAR_YES_NO)

    def test_usually_is_a_hedge(self) -> None:
        text = "Yes, I usually work Saturdays already."
        for name, reading, said in (("unclear", UNCLEAR_YES_NO, text),
                                    ("off_topic", OFF_TOPIC_YES_NO, text + " " + OTHER_TALK_70)):
            with self.subTest(reading=name):
                run, t, nxt = self.yes_no_run()
                got = run.turn(said, reading)
                self.assertOneClarification(run, t, nxt, got, said)


class TestR5TheJudgeSeesEveryAnswerOfALongTopic(ReviewRulingCase):
    @staticmethod
    def chars_of(n: int, lead: str, *parts: str) -> str:
        """``lead`` and then words from ``parts`` until the text is about ``n`` characters."""
        pool = " ".join(parts).split()
        out = lead.split()
        i = 0
        while len(" ".join(out)) < n:
            out.append(pool[i % len(pool)])
            i += 1
        return " ".join(out).rstrip(",") + "."

    def test_the_first_words_of_the_first_answer_and_the_whole_later_answers_are_shown(self) -> None:
        first = self.chars_of(2000, HEAD_60, _TAIL_A, _TAIL_B)
        second = self.chars_of(500, "After that I called her back the next morning to make sure the wallet refund "
                                    "had arrived and she had nothing else open with us.", _SHOP)
        third = self.chars_of(400, "We then added a note to the help page so that other customers with the same "
                                   "bank could ask for the wallet refund straight away.", _OTHER)
        self.assertGreater(len(first), 1950)
        t = cb.topic("competency", "deep_dive", question=FIRST_CONTACT_Q, requirements=FIRST_CONTACT_POINTS)
        run = self.run_of(cb.context(sections=[cb.section(t, cb.topic())]))
        for answer in (first, second):
            got, raw = run.keep_turn(answer, cb.judge(coverage="partial", missing=[3]))
            self.assertEqual(len(run.worded_on(t, raw)), 1, f"the topic did not stay open: {run.lines(got)}")
        request = run.c.call_for(third)
        shown = strings_in(request.messages)
        self.assertTrue(any(FIRST_WORDS in s for s in shown), "the judge lost the start of the first answer")
        for name, answer in (("second", second), ("third", third)):
            with self.subTest(answer=name):
                self.assertTrue(any(answer in s for s in shown), f"the judge was not shown the whole {name} answer")


OFF_TOPIC_50 = words_of(50, _TAIL_A, _TAIL_B)
OPEN_POINTS = "1. Names the kind of team. 2. Says why it suits them. 3. Gives an example."


class TestR6OpenEndedWithoutPoints(ReviewRulingCase):
    def test_the_off_topic_answer_is_long(self) -> None:
        self.assertEqual(len(OFF_TOPIC_50.split()), 50)

    def test_control_an_open_ended_topic_with_no_points_still_redirects_a_long_off_topic_first_answer(self) -> None:
        t = cb.topic("open_ended", "probing", question="What kind of team do you do your best work in?")
        self.assertEqual(t["requirements"], "")
        run = self.run_of(cb.context(sections=[cb.section(t, cb.topic())]))
        got = run.turn(OFF_TOPIC_50, cb.judge("off_topic", "none"))
        self.assertEqual(run.lines(got)[:1], [REDIRECT], f"today's redirect is gone: {run.lines(got)}")
        self.assertEqual(run.worded_on(t), [])

    def test_the_same_answer_on_a_topic_with_points_gets_a_follow_up(self) -> None:
        for kind in ("open_ended", "competency"):
            with self.subTest(kind=kind):
                t = cb.topic(kind, "probing", question="What kind of team do you do your best work in?",
                             requirements=OPEN_POINTS)
                run = self.run_of(cb.context(sections=[cb.section(t, cb.topic())]))
                got, raw = run.keep_turn(OFF_TOPIC_50, OFF_TOPIC_3)
                self.assertNotIn(REDIRECT, run.lines(got), f"redirected: {run.lines(got)}")
                self.assertEqual(len(run.worded_on(t, raw)), 1, f"no follow-up: {run.lines(got)}")


class TestR4ClarificationWordingAfterReview(SpokenSim):
    REFUSED = ("Do you have experience working weekends?", "Have you worked weekend shifts before?",
               "Could you say more about that?", "Is there an example you can share?",
               "Are you independent enough to manage weekends?")
    ACCEPTED = ("So, can you work rotating shifts that include some weekends?",
                "What does your availability for weekends depend on?")

    async def spoken_for(self, line: str) -> str:
        core = [session_topic("criteria", question=SHIFTS_Q), session_topic()]
        return await self.spoken_after(core=core, answer="It depends.", reading=UNCLEAR_YES_NO, line=line)

    async def test_lines_that_ask_for_experience_detail_or_a_new_condition_are_refused(self) -> None:
        for line in self.REFUSED:
            with self.subTest(line=line):
                self.assertEqual(await self.spoken_for(line), CLARIFY_FRAME + SHIFTS_Q)

    async def test_the_same_question_again_and_what_it_depends_on_are_accepted(self) -> None:
        for line in self.ACCEPTED:
            with self.subTest(line=line):
                self.assertEqual(await self.spoken_for(line), line)


if __name__ == "__main__":
    unittest.main()
