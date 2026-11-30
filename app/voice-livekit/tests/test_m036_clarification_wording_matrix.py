"""M036 stage-3 integration matrix: S06 + S07 + S13 + S09 together.

S06 (repeat / presence), S07 (narrow essential repair) and S13 (general
missing-slot follow-up) were built stacked; S09 (warm factual replies, dated
role facts) was built in parallel with them. This module proves, on the real
native coordinator under the S12 virtual clock (synthetic text only):

1. Wording: every fixed line S06 / S07 / S13 can speak obeys S09's
   non-evaluative rules (S09's own log-only claim classifier finds nothing,
   no verdict words, no rote "Noted", no figures or dates, no next-step
   promise), and S09 ON never rewrites or prefixes those lines.
2. ONE decision path: with every stage-3 child ON (and again with the
   stage-2 turn-taking children ON as well), one bot-initiated clarification
   or follow-up per question across S07 + S13, at most three per call and at
   most two essential, all debiting the existing answer re-ask budget;
   candidate-requested repeats stay outside the spontaneous allowance.
3. S09 dated facts + S13 / S07 / S06: a rewritten dated question is the
   objective every one of them repeats or narrows, and no stale date is
   ever spoken again.
4. The S06 / S07 / S13 coordinator suites re-run with S09 warm wording ON in
   every master-ON arm. S09's own swaps are mapped back to the base wording
   before the suites' baseline comparisons, so every other byte (keys,
   boundaries, budgets, decisions, lines) must still match; a non-vacuity
   test proves the swaps really were present.

Every profile pins every M036 child explicitly, so the ambient environment
cannot change which slices are active.
"""
from __future__ import annotations

import os
import re
import unittest
from unittest.mock import patch

# The suite modules install the SDK stubs before agent is imported.
from tests import test_m036_essential_repair as s07
from tests import test_m036_general_followups as s13
from tests import test_m036_repair_budget_races as races
from tests import test_m036_repeat_presence as s06
from tests import test_m036_timing_bank as timing_bank
import agent as agent_mod
import phone
import phone_question_slots as slots
import phone_warm_facts as warm

MASTER = "PHONE_M036_BUNDLE"
S01 = "PHONE_INTERRUPTED_CREDIT_GUARD"
S02 = "PHONE_WATCHDOG_SPEECH_PAUSE"
S04 = "PHONE_STALE_REPLY_CANCEL"
S14 = "PHONE_STREAMED_TAIL_RECOVERY"
S06 = "PHONE_REPEAT_PRESENCE_REPAIR"
S07 = "PHONE_ESSENTIAL_ANSWER_REPAIR"
S13 = "PHONE_GENERAL_FOLLOWUPS"
S09_WARM = "PHONE_WARM_FACTUAL_REPLIES"
S09_DATED = "PHONE_DATED_ROLE_FACTS"
#: Children of other stages that change nothing in these synthetic schedules
#: but are pinned off so an ambient value cannot leak in.
OTHERS_OFF = {name: "off" for name in (
    "PHONE_SAARAS_V4", "PHONE_BULBUL_V4", "PHONE_STT_FINAL_METRICS",
    "PHONE_CARRIER_CALLBACK_GUARD", "PHONE_M036_SIMULATION",
)}
TURN_TAKING = (S01, S02, S04, S14)
STAGE3 = (S06, S07, S13, S09_WARM, S09_DATED)


def profile(master="on", *, on=(), off=()):
    values = dict(OTHERS_OFF)
    values["PHONE_FOLLOWUP_WORDING"] = "fixed"  # M036 S13: the fixed (rollback) wording
    values[MASTER] = master
    for name in TURN_TAKING + STAGE3:
        values[name] = "off"
    for name in on:
        values[name] = "on"
    for name in off:
        values[name] = "off"
    return values


ALL_ON = profile(on=(S06, S07, S13, S09_WARM, S09_DATED))
NO_S09 = profile(on=(S06, S07, S13))
ALL_WITH_TURN_TAKING = profile(on=(S06, S07, S13, S09_WARM, S09_DATED) + TURN_TAKING)
NO_S09_WITH_TURN_TAKING = profile(on=(S06, S07, S13) + TURN_TAKING)
ALL_MASTER_OFF = profile("off", on=(S06, S07, S13, S09_WARM, S09_DATED) + TURN_TAKING)
EVERYTHING_OFF = profile("off")

#: Everything in a coordinator result that S09 may legitimately change is
#: wording; these keys are the structure that must not change.
STRUCTURE = ("keys", "outcomes", "answer_reasks", "interrupt_reasks", "drift_reasks",
             "ledger", "s07", "s13", "held", "logical_turns")

#: S09's non-evaluative rules as a fixed-copy check (the model-facing rules
#: live in phone_warm_facts.PHONE_WARM_FACTUAL_TEXT).
_VERDICT_WORDS = re.compile(
    r"\b(?:great|perfect|excellent|brilliant|awesome|amazing|solid|fine|good|"
    r"reasonable|workable|doable|impressive|nice|wonderful|fit|match|noted)\b", re.I)
_PROMISE_WORDS = re.compile(
    r"\b(?:next steps?|round|rounds|shortlist\w*|selected|offer letter|get back|"
    r"be in touch|call you|reach out|follow up)\b", re.I)
_MONTHS = re.compile(
    r"\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b", re.I)


def _fixed_lines():
    """Every fixed line S06 / S07 / S13 can speak, with its source label."""
    lines = []
    for kind in phone.PHONE_REPEAT_PRESENCE_LEADS:
        lines.append(("s06:" + kind, phone.phone_repeat_presence_reply(kind, s07.NOTICE_Q)))
    for kind in phone.PHONE_ESSENTIAL_REPAIR_KINDS:
        for question in (s07.NOTICE_Q, s07.CURRENT_Q, s07.EXPECTED_Q,
                         warm.PHONE_OPEN_AVAILABILITY_OBJECTIVE):
            lines.append(("s07:" + kind, phone.phone_essential_repair_line(kind, question)))
    lines.append(("s07:notice_ask", phone.PHONE_ESSENTIAL_NOTICE_ASK))
    for shape, question in s13.Q.items():
        resolved = slots.resolve_question_spec(question)
        if resolved is None:
            continue
        for slot_id in slots.FOLLOWUP_WORDING:
            if not slot_id.startswith(shape + "."):
                continue
            ask = slots.followup_ask(resolved, slot_id)
            if ask is not None:
                lines.append(("s13:" + slot_id, ask[0]))
    return lines


def _instruction_texts():
    return (
        ("s06:instruction", agent_mod.PHONE_REPEAT_PRESENCE_INSTRUCTION),
        ("s06:control", agent_mod.PHONE_REPEAT_PRESENCE_CONTROL),
        ("s07:instruction", agent_mod.PHONE_ESSENTIAL_REPAIR_INSTRUCTION),
        ("s07:control", agent_mod.PHONE_ESSENTIAL_REPAIR_CONTROL),
        ("s13:instruction", agent_mod.PHONE_GENERAL_FOLLOWUP_INSTRUCTION),
        ("s13:control", agent_mod.PHONE_GENERAL_FOLLOWUP_CONTROL),
    )


class TestFixedClarificationWordingFollowsS09(unittest.TestCase):
    def test_every_fixed_line_is_non_evaluative_by_s09s_rules(self):
        lines = _fixed_lines()
        sources = {label.split(":")[0] for label, _ in lines}
        self.assertEqual(sources, {"s06", "s07", "s13"})
        self.assertGreaterEqual(len([1 for label, _ in lines if label.startswith("s13:")]), 10)
        for label, text in lines:
            with self.subTest(label=label, text=text):
                self.assertIsNone(warm.phone_reply_claim_category(text), "S09 claim audit")
                self.assertNotRegex(text, _VERDICT_WORDS)
                self.assertNotRegex(text, _PROMISE_WORDS)
                self.assertNotRegex(text, r"\d", "never restates or invents a figure")
                self.assertNotRegex(text, _MONTHS, "never names a date")
                self.assertNotIn("!", text, "no exclamation-heavy warmth")
                self.assertFalse(text.lower().startswith("noted"), "no rote Noted")

    def test_instruction_texts_never_contradict_s09(self):
        # They forbid judging, restating figures and adding asks; none of
        # them asks for praise, a verdict or a promise.
        for label, text in _instruction_texts():
            with self.subTest(label=label):
                self.assertIsNone(warm.phone_reply_claim_category(text))
                self.assertNotRegex(text, _PROMISE_WORDS)
                self.assertNotRegex(text.lower(), r"\b(?:praise|compliment|reassure)\b")
        for label in ("s07:instruction", "s13:instruction"):
            text = dict(_instruction_texts())[label]
            self.assertRegex(text, r"[Dd]o not comment on or judge")
            self.assertRegex(text, r"restate any figure")

    def test_s09_on_never_rewrites_or_prefixes_the_fixed_lines(self):
        base = {}
        with patch.dict(os.environ, profile(on=(S06, S07, S13))):
            for label, text in _fixed_lines():
                base[label + "|" + text] = text
            openers_off = phone._PHONE_EXPRESSIVE_FALLBACK_OPENERS
        with patch.dict(os.environ, ALL_ON):
            again = {label + "|" + text: text for label, text in _fixed_lines()}
            self.assertEqual(again, base)
            self.assertEqual(
                tuple(warm.phone_warm_fallback_openers(openers_off)),
                warm.PHONE_WARM_FALLBACK_OPENERS, "S09 is really ON here")
        for opener in warm.PHONE_WARM_FALLBACK_OPENERS + warm._BASE_FALLBACK_OPENERS:
            for _label, text in _fixed_lines():
                self.assertFalse(text.startswith(opener), "no fallback opener on a fixed line")

    def test_s13_followup_for_the_dated_question_never_asks_the_date(self):
        resolved = slots.resolve_question_spec(s13.Q["q8"])
        self.assertIsNotNone(resolved)
        for slot_id in slots.FOLLOWUP_WORDING:
            if slot_id.startswith("q8."):
                ask = slots.followup_ask(resolved, slot_id)
                if ask is not None:
                    self.assertNotRegex(" ".join(ask), _MONTHS)
                    self.assertNotRegex(" ".join(ask), r"\b(?:start|join)\w*\s+by\b")


class _Matrix(s13._S13Coordinator):
    """The S13 driver (which itself extends S07's and S06's) on explicit
    whole-bundle profiles."""

    def run_profile(self, turns, values, **kwargs):
        return self.run_virtual(lambda clock: self.run_turns(clock, turns, **kwargs), values)

    def pair(self, turns, *, turn_taking=False, **kwargs):
        on = ALL_WITH_TURN_TAKING if turn_taking else ALL_ON
        ref = NO_S09_WITH_TURN_TAKING if turn_taking else NO_S09
        return self.run_profile(turns, ref, **kwargs), self.run_profile(turns, on, **kwargs)

    def assertSameStructure(self, ref, on):
        for key in STRUCTURE:
            self.assertEqual(on.get(key), ref.get(key), key)
        # Durable rows and every spoken line are byte-identical once S09's
        # own wording swaps are mapped back (no dated question here).
        self.assertEqual(_unswap(on["boundaries"]), ref["boundaries"])
        self.assertEqual([_unswap(step["fallback"]) for step in on["trace"]],
                         [step["fallback"] for step in ref["trace"]])
        self.assertEqual([step["objective"] for step in on["trace"]],
                         [step["objective"] for step in ref["trace"]])



class TestOneDecisionPathAllOn(_Matrix):
    def _both(self, turns, **kwargs):
        for turn_taking in (False, True):
            with self.subTest(turn_taking=turn_taking):
                ref, on = self.pair(turns, turn_taking=turn_taking, **kwargs)
                self.assertSameStructure(ref, on)
                yield ref, on

    def test_s13_follow_up_with_s09_on(self):
        self.QUESTIONS = (("k1", s13.Q["q3"]), ("k2", s13.NEXT_Q))
        for _ref, on in self._both(["I used to handle around 120 calls daily.", "About three hours."]):
            self.assertEqual(on["trace"][0]["fallback"], s13.line("q3.talk_time", s13.Q["q3"]))
            self.assertEqual(on["s13"], ["general_hold", "general_response_accepted"])
            self.assertEqual(on["ledger"], (1, 0))
            self.assertEqual(on["answer_reasks"], {"k1": 1})
            self.assertEqual(on["keys"], ["k1"])

    def test_s07_repair_with_s09_on(self):
        self.QUESTIONS = (("k1", s07.NOTICE_Q), ("k2", s07.CURRENT_Q))
        for _ref, on in self._both([s07.UNRELATED, "Thirty days."]):
            self.assertEqual(on["trace"][0]["fallback"], s07.NOTICE_LINE)
            self.assertEqual(on["s07"][0], "essential_hold")
            self.assertEqual(on["ledger"], (1, 1))
            self.assertEqual(on["answer_reasks"], {"k1": 1})
            self.assertEqual(on["keys"], ["k1"])
            self.assertNotIn("general_hold", on["s13"])

    def test_candidate_repeat_request_spends_no_spontaneous_allowance(self):
        self.QUESTIONS = (("k1", s13.Q["q3"]), ("k2", s13.NEXT_Q))
        turns = ["Could you repeat that?", "I used to handle around 120 calls daily.",
                 "About three hours."]
        for _ref, on in self._both(turns):
            q1 = on["questions"][0]
            self.assertEqual(on["trace"][0]["fallback"], phone.phone_repeat_presence_reply("repeat", q1))
            self.assertEqual(on["trace"][0]["answer_reasks"], {}, "routed repeat: no answer budget")
            self.assertEqual(on["trace"][1]["fallback"], s13.line("q3.talk_time", s13.Q["q3"]),
                             "the follow-up is still available after a candidate repeat")
            self.assertEqual(on["ledger"], (1, 0))
            self.assertEqual(on["keys"], ["k1"])

    def test_one_spontaneous_probe_per_question_across_s07_and_s13(self):
        # The essential repair spends k1's one allowance; the later partial
        # answer (amount without the negotiation stance) would earn an S13
        # follow-up on its own, but the key is spent.
        self.QUESTIONS = (("k1", s13.Q["q7"]), ("k2", s13.NEXT_Q))
        alone = self.run_profile(["My expected CTC is 6 lakhs."], ALL_ON)
        self.assertEqual(alone["s13"][0], "general_hold", "the partial alone earns a follow-up")
        for _ref, on in self._both([s07.UNRELATED, "My expected CTC is 6 lakhs."]):
            self.assertEqual(on["s07"][0], "essential_hold")
            self.assertNotIn("general_hold", on["s13"])
            self.assertEqual(on["ledger"], (1, 1))
            self.assertEqual(on["answer_reasks"], {"k1": 1}, "one bot-initiated ask on k1")
            self.assertEqual(on["keys"], ["k1"], "advance once, honestly")
            self.assertIsNone(on["held"])

    def test_three_per_call_and_essential_subset_share_one_ledger(self):
        # The S13 suite's own cap schedule, now with S09 (warm + dated) ON.
        self.QUESTIONS = (("k1", s07.NOTICE_Q), ("k2", s13.Q["q7"]), ("k3", s13.Q["q3"]),
                          ("k4", s13.Q["q10"]), ("k5", s13.NEXT_Q))
        turns = [s07.UNRELATED, "Thirty days.",
                 "Negotiable.", "Around nine lakhs.",
                 "Around 120 calls daily.", "Three hours.",
                 "I handled UPSC courses."]
        for _ref, on in self._both(turns):
            self.assertEqual(on["ledger"], (3, 1))
            self.assertEqual(on["s07"].count("essential_hold"), 1)
            self.assertEqual(on["s13"].count("general_hold"), 2)
            self.assertEqual(on["s13"][-1], "general_exhausted")
            self.assertEqual(on["keys"], ["k1", "k2", "k3", "k4"])
            self.assertLessEqual(max(on["answer_reasks"].values()), 2)

    def test_master_off_with_every_child_on_equals_all_off(self):
        self.QUESTIONS = (("k1", s13.Q["q8"]), ("k2", s13.Q["q3"]), ("k3", s13.NEXT_Q))
        turns = [s07.UNRELATED, "Thirty days.", "Could you repeat that?",
                 "Around 120 calls daily.", "Three hours."]
        off = self.run_profile(turns, EVERYTHING_OFF)
        mixed = self.run_profile(turns, ALL_MASTER_OFF)
        self.assertEqual(s13._S13Coordinator._comparable(mixed), s13._S13Coordinator._comparable(off))
        self.assertEqual(off["ledger"], (0, 0))
        self.assertIn("November", off["questions"][0], "OFF keeps the stored dated ask")


class TestDatedFactsWithClarification(_Matrix):
    def test_s13_narrows_the_rewritten_question_and_never_speaks_the_date(self):
        self.QUESTIONS = (("k1", s13.Q["q8"]), ("k2", s13.NEXT_Q))
        ref, on = self.pair(["Yes", "Fifteen days."])
        self.assertEqual(on["questions"][0], warm.PHONE_OPEN_AVAILABILITY_OBJECTIVE)
        self.assertIn("November", ref["questions"][0])
        self.assertEqual(on["trace"][0]["fallback"], s13.line("q8.notice", s13.Q["q8"]))
        self.assertEqual(on["s13"], ref["s13"])
        self.assertEqual(on["keys"], ["k1"])
        for step in on["trace"]:
            self.assertNotIn("November", step["instructions"])
            self.assertNotIn("November", step["fallback"] or "")
            self.assertNotEqual(step["objective"], s13.Q["q8"])

    def test_s07_and_s06_repeat_the_rewritten_objective(self):
        self.QUESTIONS = (("k1", s13.Q["q8"]), ("k2", s13.NEXT_Q))
        _ref, on = self.pair([s07.UNRELATED, "Could you repeat that?", "Thirty days."])
        open_q = warm.PHONE_OPEN_AVAILABILITY_OBJECTIVE
        self.assertEqual(on["trace"][0]["fallback"], s07.NOTICE_LINE, "targeted notice ask")
        self.assertEqual(on["trace"][0]["objective"], open_q)
        self.assertEqual(on["trace"][1]["fallback"], phone.phone_repeat_presence_reply("repeat", open_q))
        self.assertEqual(on["trace"][1]["objective"], open_q)
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["ledger"], (1, 1))
        for step in on["trace"]:
            self.assertNotIn("November", step["instructions"])
            self.assertNotIn("November", step["fallback"] or "")


# ── 4. The S06 / S07 / S13 coordinator suites with S09 warm wording ON ──────

def _s09_pairs():
    pairs = [warm._EMOTION_SWAP, warm._OPENER_SWAP, warm._STYLE_SWAP, warm._CLOSE_SWAP]
    pairs += list(warm._RIDER_SWAPS)
    pairs += list(zip(warm._BASE_FALLBACK_OPENERS, warm.PHONE_WARM_FALLBACK_OPENERS))
    # Longest first, so a swap that contains another is undone whole.
    return sorted(((new, old) for old, new in pairs), key=lambda p: -len(p[0]))


_S09_BACK = _s09_pairs()


def _unswap(value):
    if isinstance(value, str):
        for new, old in _S09_BACK:
            if new in value:
                value = value.replace(new, old)
        return value.replace(warm.PHONE_WARM_FACTUAL_TEXT, "")
    if isinstance(value, dict):
        return {k: _unswap(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_unswap(v) for v in value]
    if isinstance(value, tuple) and not hasattr(value, "_fields"):
        return tuple(_unswap(v) for v in value)
    return value


class _WithS09Warm:
    """Mixin: every master-ON arm of the inherited suite also runs S09's warm
    wording; S09's own swaps are mapped back before the suite compares."""

    swapped_runs = 0

    def run_virtual(self, scenario, values=None):
        values = dict(timing_bank._PROFILES[0] if values is None else values)
        if values.get(MASTER) == "on":
            values[S09_WARM] = "on"
        values.setdefault(S09_WARM, "off")
        values[S09_DATED] = "off"  # the dated rewrite is covered above
        raw = super().run_virtual(scenario, values)
        back = _unswap(raw)
        if back != raw:
            type(self).swapped_runs += 1
        return back


class TestS06SuiteWithS09Warm(_WithS09Warm, s06.TestRepeatPresenceCoordinator):
    pass


class TestS07SuiteWithS09Warm(_WithS09Warm, s07.TestEssentialRepairCoordinator):
    pass


class TestS07DeliveryWithS09Warm(_WithS09Warm, s07.TestEssentialRepairDeliveryAndTime):
    pass


class TestS07CorrectionWithS09Warm(_WithS09Warm, s07.TestEssentialRepairCorrection):
    pass


class TestS13SuiteWithS09Warm(_WithS09Warm, s13.TestGeneralFollowupCoordinator):
    pass


class TestS13RacesWithS09Warm(_WithS09Warm, s13.TestGeneralFollowupRaces):
    pass


class TestS13AdmissionWithS09Warm(_WithS09Warm, s13.TestGeneralFollowupAdmission):
    pass


class TestBudgetRacesWithS09Warm1(_WithS09Warm, races.TestDecisionConsumption):
    pass


class TestBudgetRacesWithS09Warm2(_WithS09Warm, races.TestCounterRaces):
    pass


class TestBudgetRacesWithS09Warm3(_WithS09Warm, races.TestInterruptedOwnership):
    pass


class TestBudgetRacesWithS09Warm4(_WithS09Warm, races.TestProtectedAndWait):
    pass


class TestBudgetRacesWithS09Warm5(_WithS09Warm, races.TestEssentialRepairRaces):
    pass


class TestBudgetRacesWithS09Warm6(_WithS09Warm, races.TestGeneralFollowupBudgetRaces):
    pass


class TestS09WarmRerunIsNotVacuous(_Matrix):
    def test_s09_swaps_are_present_and_only_they_are_mapped_back(self):
        self.QUESTIONS = (("k1", s13.Q["q3"]), ("k2", s13.NEXT_Q))
        turns = ["I used to handle around 120 calls daily.", "About three hours."]
        warm_on = self.run_profile(turns, profile(on=(S06, S07, S13, S09_WARM)))
        warm_off = self.run_profile(turns, NO_S09)
        self.assertNotEqual(warm_on, warm_off, "S09 changed some wording in this schedule")
        self.assertEqual(_unswap(warm_on), _unswap(warm_off))
        self.assertEqual(_unswap(warm_off), warm_off, "the map never touches S09-OFF output")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
