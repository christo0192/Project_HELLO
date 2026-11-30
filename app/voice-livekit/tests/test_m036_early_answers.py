"""S23 early-answer mapping: the pure extractor, objectives, ledger and say-back check.

Synthetic generic phrases only (tests/fixtures/m036_early_answer_banks.json):
the design's banks, the adversarial review's hostile utterances and an
independently written set. Every negative must stay unmapped; every positive
maps with the candidate's own words as its span.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import time
import types
import unittest
from unittest.mock import patch

import phone
import phone_early_answers as ea
from tests import m036_early_answer_harness as h

BANKS = json.loads((Path(__file__).parent / "fixtures" / "m036_early_answer_banks.json")
                   .read_text(encoding="utf-8"))
CITY = "bangalore"


def _q(key, text):
    return phone.PhonePlanQuestion(key, text, True, None)


def _plan(questions=h.PLAN):
    return types.SimpleNamespace(questions=[_q(f"q{i}", t) for i, t in enumerate(questions, start=1)])


class TestFlag(unittest.TestCase):
    def test_literal_reader_requires_master_and_child(self):
        for master, child, expected in (
            (None, None, False), ("on", None, False), (None, "on", False), ("off", "on", False),
            ("on", "off", False), ("on", "on", True), (" ON ", " On ", True), ("on", "1", False),
        ):
            env = {k: v for k, v in (("PHONE_M036_BUNDLE", master), (ea.FLAG, child)) if v is not None}
            with self.subTest(master=master, child=child), patch.dict(os.environ, env, clear=True):
                self.assertIs(ea.early_answer_mapping_enabled(), expected)

    def test_source_reads_the_literal_flag(self):
        source = Path(ea.__file__).read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_EARLY_ANSWER_MAPPING")', source)


class TestObjectives(unittest.TestCase):
    def test_supported_templates_by_signature_not_position(self):
        self.assertEqual(ea.objective_of(_q("x", h.Q7)).kind, ea.EXPECTED_CTC)
        self.assertEqual(ea.objective_of(_q("x", h.Q8_OPEN)).kind, ea.NOTICE)
        q9 = ea.objective_of(_q("x", h.Q9))
        self.assertEqual((q9.kind, q9.city), (ea.LOCATION, "bangalore"))
        # Integration 4c: S13's ONE missing-part table (PART_LABEL), filled from the plan.
        self.assertEqual(q9.part_text("area"), "which part of Bangalore they live in")
        self.assertEqual(q9.part_text("relocation"), "whether they are willing to relocate to Bangalore")
        self.assertEqual(ea.objective_of(_q("x", h.Q7)).part_text("stance"),
                         "how open they are to negotiating that expected CTC")

    def test_unsupported_questions_are_asked_normally(self):
        for text in (h.Q1, h.Q2, h.Q3, h.Q4, h.Q5, h.Q6, h.Q10, "What is your notice period?",
                     "Where do you live?", "How many years of total sales experience do you have?"):
            with self.subTest(text=text):
                self.assertIsNone(ea.objective_of(_q("x", text)))

    def test_dated_q8_with_a_live_date_is_unsupported_and_its_rewrite_is_notice(self):
        dated = ("What is your notice period, and if things move ahead, would you be able to start by "
                 "November 10th?")
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "off"}, clear=True):
            self.assertIsNone(ea.objective_of(_q("x", dated)))
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "on", "PHONE_DATED_ROLE_FACTS": "on",
                                     "PHONE_ROLE_JOINING_DATE": "UNKNOWN"}, clear=True):
            objective = ea.objective_of(_q("x", dated))
        self.assertEqual((objective.kind, objective.spec_id), (ea.NOTICE, "q8.notice_rewritten"))


class TestBanks(unittest.TestCase):
    def test_every_positive_maps_with_its_own_words(self):
        for case in BANKS["positives"]:
            with self.subTest(id=case["id"], text=case["text"]):
                got = ea.extract(case["kind"], case["text"], city=case.get("city", CITY))
                self.assertIsNotNone(got)
                self.assertEqual(got.decision, "map", got)
                self.assertIn(case["span"].casefold(), got.span.casefold())
                self.assertLessEqual(len(got.span), ea.SPAN_MAX)

    def test_positive_coverage_full_or_partial(self):
        questions = {ea.NOTICE: h.Q8_OPEN, ea.EXPECTED_CTC: h.Q7, ea.LOCATION: h.Q9}
        for case in BANKS["positives"]:
            with self.subTest(id=case["id"]):
                ledger = ea.EarlyAnswerLedger()
                plan = types.SimpleNamespace(questions=[_q("a", h.Q1), _q("b", questions[case["kind"]])])
                ledger.observe(case["text"], plan=plan, answering_index=0, exchange_id=1, revision=1)
                self.assertEqual(ledger.coverage(plan.questions[1]).status, case["coverage"])

    def test_no_negative_ever_maps(self):
        wrong = []
        for case in BANKS["negatives"]:
            got = ea.extract(case["kind"], case["text"], city=case.get("city", CITY))
            if got is not None and got.decision == "map":
                wrong.append((case["id"], got.category))
        self.assertEqual(wrong, [])

    def test_banks_are_large_enough(self):
        self.assertGreaterEqual(len(BANKS["positives"]), 64)
        # The adversarial review's probe set (V*) is part of the negatives.
        self.assertGreaterEqual(len(BANKS["negatives"]), 210)
        self.assertGreaterEqual(sum(case["id"].startswith("V") for case in BANKS["negatives"]), 80)


class TestExtractorDetails(unittest.TestCase):
    def test_spoken_numbers_are_kept_as_said(self):
        self.assertEqual(ea.extract(ea.NOTICE, "My notice period is thirty days.").span, "thirty days")

    def test_selection_conditional_is_not_hypothetical(self):
        self.assertEqual(ea.extract(ea.NOTICE, "If I get selected, I can join within 15 days.").decision, "map")

    def test_e0995421_shape_and_uh_splits_the_thought(self):
        text = ("So I am looking out for uh 16 LPA if the location is in Bangalore. And um I'm open "
                "to join immediately and uh negotiation provided with the role uh if I mean the "
                "leadership role.")
        got = ea.extract(ea.NOTICE, text)
        self.assertEqual((got.decision, got.category), ("map", "immediate"))

    def test_qualifiers_and_ranges_kept_or_refused(self):
        self.assertEqual(ea.extract(ea.EXPECTED_CTC, "I'm looking for 7 to 8 LPA.").span, "7 to 8 LPA")
        self.assertEqual(ea.extract(ea.EXPECTED_CTC, "I am expecting 6 LPA fixed.").span, "6 LPA fixed")
        self.assertEqual(ea.extract(ea.NOTICE, "Notice period is 30 to 60 days.").decision, "ask")

    def test_non_bangalore_city_has_no_area_list(self):
        self.assertEqual(ea.extract(ea.LOCATION, "I stay in Koramangala.", city="pune").decision, "ask")
        got = ea.extract(ea.LOCATION, "I live in Pune.", city="pune")
        self.assertEqual((got.decision, got.category), ("map", "local_city"))

    def test_place_list_with_another_city_is_refused(self):
        got = ea.extract(ea.LOCATION, "I stay in Koramangala and sometimes in Pune.")
        self.assertNotEqual(getattr(got, "decision", None), "map")

    def test_bounded_inputs_finish_fast(self):
        loop = "one two three four five " * 400
        for text in (loop + " notice period days", "My notice period is 30 days. " * 200,
                     "I am staying in " + "Koramangala " * 400, "expecting " + "6 LPA " * 600):
            for kind in ea.KINDS:
                start = time.perf_counter()
                ea.extract(kind, text, city=CITY)
                self.assertLess((time.perf_counter() - start) * 1000, 50, (kind, text[:30]))

    def test_non_latin_asks(self):
        self.assertEqual(ea.extract(ea.NOTICE, "नोटिस notice 30 days").category,
                         "non_latin_script")


class TestLedger(unittest.TestCase):
    def setUp(self):
        self.plan = _plan()
        self.ledger = ea.EarlyAnswerLedger()
        self.q8, self.q9 = self.plan.questions[7], self.plan.questions[8]

    def observe(self, text, answering, exchange, revision=1):
        return self.ledger.observe(text, plan=self.plan, answering_index=answering,
                                   exchange_id=exchange, revision=revision)

    def test_asked_and_past_keys_are_never_recorded(self):
        self.observe("My notice period is 30 days.", 7, 1)
        self.assertEqual(self.ledger.coverage(self.q8).status, ea.NONE)
        self.observe("I'm staying in Koramangala.", 8, 2)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.NONE)

    def test_same_exchange_replaces_and_a_later_same_value_keeps(self):
        self.observe("I'm staying in Bangalore.", 3, 1)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.PARTIAL)
        self.observe("I'm staying in Bangalore. I'm staying in Koramangala.", 3, 1, 2)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.FULL)
        self.observe("Yes I stay in Koramangala.", 4, 2)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.FULL)

    def test_a_change_without_a_cue_contests_and_with_a_cue_replaces(self):
        self.observe("I'm staying in Koramangala.", 3, 1)
        self.observe("I stay in Whitefield.", 4, 2)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.NONE)
        ledger = ea.EarlyAnswerLedger()
        ledger.observe("I'm staying in Koramangala.", plan=self.plan, answering_index=3,
                       exchange_id=1, revision=1)
        ledger.observe("Sorry, actually I stay in Whitefield.", plan=self.plan, answering_index=4,
                       exchange_id=2, revision=1)
        cov = ledger.coverage(self.q9)
        self.assertEqual((cov.status, cov.span), (ea.FULL, "I stay in Whitefield"))

    def test_an_earlier_move_is_not_a_contest(self):
        # Provider smoke 5acba9be: "got married and shifted to Bangalore" (past)
        # had contested a clear residence; a past move is not a refusal.
        self.observe("Yes, I'm staying in Koramangala only.", 3, 1)
        self.observe("I got married and shifted to Bangalore, I believe in stability.", 4, 2)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.FULL)
        self.observe("I will shift to Pune next month.", 5, 3)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.NONE)

    def test_a_yes_answers_the_one_binary_part_asked(self):
        # Provider smoke 156ac17a: "Yeah, obviously." to the relocation-only ask.
        self.observe("I'm comfortable, but currently I'm staying in Hyderabad.", 3, 1)
        self.ledger.arm_partial(self.q9, self.ledger.coverage(self.q9))
        self.assertTrue(self.ledger.partial_answered(self.q9, "Yeah, obviously."))
        self.assertTrue(self.ledger.partial_answered(self.q9, "No, I can't relocate."))
        self.assertFalse(self.ledger.partial_answered(self.q9, "I have two kids."))

    def test_a_later_refusal_of_the_same_kind_contests(self):
        self.observe("I'm staying in Koramangala.", 3, 1)
        self.observe("I will shift to Pune next month.", 5, 2)
        self.assertEqual(self.ledger.coverage(self.q9).status, ea.NONE)

    def test_partial_parts_and_plan_fragments(self):
        self.observe("Currently I'm residing in Bangalore.", 0, 1)
        cov = self.ledger.coverage(self.q9)
        self.assertEqual((cov.status, cov.missing, cov.part_text), (ea.PARTIAL, "q9.area",
                                                                    "which part of Bangalore they live in"))
        self.observe("My current CTC is 4 LPA. I'm expecting a 30 percent hike.", 5, 2)
        cov = self.ledger.coverage(self.plan.questions[6])
        self.assertEqual((cov.status, cov.missing), (ea.PARTIAL, "q7.stance"))

    def test_correction_after_skip_arms_one_rider(self):
        self.observe("I'm staying in Koramangala.", 3, 1)
        self.ledger.note_skipped(self.q9, 5)
        self.observe("Sorry, I live in HSR Layout actually.", 9, 6)
        self.assertEqual(self.ledger.take_correction(), ("where they live", "I live in HSR Layout"))
        self.assertIsNone(self.ledger.take_correction())

    def test_unheard_sayback_is_rearmed_once(self):
        self.ledger.arm_sayback([(ea.LOCATION, "staying in Koramangala")], 4)
        self.assertIsNone(self.ledger.on_new_turn(4, prior_first_audio=False))
        self.assertEqual(self.ledger.on_new_turn(5, prior_first_audio=False), "sayback_unheard")
        self.assertEqual(self.ledger.take_rearm(), [(ea.LOCATION, "staying in Koramangala")])
        self.assertEqual(self.ledger.take_rearm(), [])
        # Played to audio but the line never said the value (a fallback): unheard.
        self.ledger.arm_sayback([(ea.NOTICE, "30 days")], 6)
        self.assertEqual(self.ledger.on_new_turn(7, prior_first_audio=True,
                                                 delivered_line=h.Q9), "sayback_unheard")
        self.ledger.arm_sayback([(ea.NOTICE, "30 days")], 8)
        self.assertEqual(self.ledger.on_new_turn(9, prior_first_audio=True,
                                                 delivered_line="Thirty days, noted. " + h.Q9),
                         "sayback_played")

    def test_inherited_skip_is_narrowed_only_by_a_real_refusal(self):
        self.assertFalse(self.ledger.vetoes_inherited(self.q8, "I can join in a couple of months."))
        self.assertTrue(self.ledger.vetoes_inherited(self.q8, "I cannot join immediately."))
        self.assertFalse(self.ledger.vetoes_inherited(self.plan.questions[5], "anything"))

    def test_partial_delivery_and_answer(self):
        self.observe("Currently I'm residing in Bangalore.", 0, 1)
        self.ledger.arm_partial(self.q9, self.ledger.coverage(self.q9))
        self.assertTrue(self.ledger.partial_ask_delivered(self.q9, "Got it. Which part of the city?"))
        self.assertFalse(self.ledger.partial_ask_delivered(self.q9, "Got it. Are you in Bangalore?"))
        self.assertTrue(self.ledger.partial_answered(self.q9, "HSR Layout."))
        self.assertFalse(self.ledger.partial_answered(self.q9, "Yes."))


class TestSayBackFidelity(unittest.TestCase):
    def test_changed_values_are_caught_and_own_values_pass(self):
        notice = [ea.SayBack(ea.NOTICE, "30 days")]
        self.assertTrue(ea.sayback_mismatch("Noted, 60 days' notice,", notice))
        self.assertFalse(ea.sayback_mismatch("Noted, thirty days' notice,", notice))
        self.assertFalse(ea.sayback_mismatch("Got it, 30 days,", notice))
        place = [ea.SayBack(ea.LOCATION, "I'm staying in Koramangala")]
        self.assertTrue(ea.sayback_mismatch("Got it, you're staying in Whitefield.", place))
        self.assertFalse(ea.sayback_mismatch("Got it, you're in Koramangala.", place))
        pay = [ea.SayBack(ea.EXPECTED_CTC, "30 percent hike")]
        self.assertTrue(ea.sayback_mismatch("So a 40 percent hike,", pay))
        self.assertFalse(ea.sayback_mismatch("So a 30% hike,", pay))

    def _guarded(self, reply, facts, answer, step=3):
        said = [answer, *(span for _, span in facts)]
        guard = phone.phone_warm_facts.PhoneWarmAckGuard(
            phone.phone_warm_facts.phone_warm_ack_support(*said, h.Q10),
            objective=h.Q10, candidate_texts=said, last_answer=" ".join(said),
            extra_check=phone._m036_sayback_check((ea.sayback_facts(facts), answer)),
        )
        out = "".join(guard.feed(reply[i:i + step]) for i in range(0, len(reply), step))
        return out + guard.flush()

    def test_s09_guard_drops_an_invented_sayback_and_keeps_the_own_value(self):
        facts = [(ea.LOCATION, "I'm staying in Koramangala"), (ea.NOTICE, "30 days")]
        answer = "My notice period is 30 days."
        for step in (1, 4, 1000):
            with self.subTest(step=step):
                own = "Got it, 30 days, and you're staying in Koramangala. " + h.Q10
                self.assertEqual(self._guarded(own, facts, answer, step), own)
                invented = "Got it, and you're staying in Whitefield. " + h.Q10
                out = self._guarded(invented, facts, answer, step)
                self.assertNotIn("Whitefield", out)
                self.assertIn(h.Q10, out)
                moved = "Noted, 60 days' notice. " + h.Q10
                self.assertNotIn("60 days", self._guarded(moved, facts, answer, step))

    def test_only_the_sayback_check_runs_when_s09_stands_aside(self):
        check = phone._m036_sayback_check(
            (ea.sayback_facts([(ea.NOTICE, "30 days")]), "Okay? My notice is 30 days."))
        guard = phone.phone_warm_facts.PhoneWarmAckGuard(set(), objective=h.Q9, extra_check=check,
                                                         only_extra=True)
        for reply, kept in (("Sure, the shift is a day shift. Noted, 30 days. " + h.Q9, True),
                            ("Sure, the shift is a day shift. Noted, 45 days. " + h.Q9, False)):
            out = "".join(guard.feed(reply[i:i + 5]) for i in range(0, len(reply), 5)) + guard.flush()
            self.assertEqual("30 days" in out, kept)
            self.assertNotIn("45 days", out)
            self.assertIn(h.Q9, out)
            guard = phone.phone_warm_facts.PhoneWarmAckGuard(set(), objective=h.Q9, extra_check=check,
                                                             only_extra=True)

    def test_without_a_sayback_the_guard_is_unchanged(self):
        reply = "Got it, and you're staying in Whitefield. " + h.Q10
        plain = phone.phone_warm_facts.PhoneWarmAckGuard(set(), objective=h.Q10)
        out = "".join(plain.feed(reply[i:i + 3]) for i in range(0, len(reply), 3)) + plain.flush()
        self.assertEqual(out, reply)

    def test_value_words_the_sayback_must_carry(self):
        self.assertEqual(ea.values_text([(ea.LOCATION, "I'm staying in Koramangala")]), '"Koramangala"')
        self.assertEqual(ea.values_text([(ea.NOTICE, "30 days"), (ea.LOCATION, "I live in HSR Layout")]),
                         '"30 days" and "HSR Layout"')

    def test_the_answer_just_given_is_allowed(self):
        pay = [ea.SayBack(ea.EXPECTED_CTC, "6 LPA")]
        self.assertFalse(ea.sayback_mismatch("Thanks, 4 LPA now and 6 LPA expected,", pay,
                                             "My current CTC is 4 LPA."))


if __name__ == "__main__":
    unittest.main()
