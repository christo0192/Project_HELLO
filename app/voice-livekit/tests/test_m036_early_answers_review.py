"""S23 adversarial-review fixes (MF1-MF10, N1-N7): the pure extractor and ledger.

Synthetic generic phrases only. Every case below mapped (or was judged)
wrongly at 1b73e72b; the rule is still "when unsure, ask".
"""
from __future__ import annotations

import types
import unittest

import phone
import phone_early_answers as ea
from tests import m036_early_answer_harness as h

CITY = "bangalore"


def _q(key, text):
    return phone.PhonePlanQuestion(key, text, True, None)


class _LedgerCase(unittest.TestCase):
    def setUp(self):
        self.plan = types.SimpleNamespace(
            questions=[_q(f"q{i}", t) for i, t in enumerate(h.PLAN, start=1)])
        self.ledger = ea.EarlyAnswerLedger()
        self.q7, self.q8, self.q9 = self.plan.questions[6], self.plan.questions[7], self.plan.questions[8]

    def turns(self, *texts, start=1):
        for offset, text in enumerate(texts):
            self.ledger.observe(text, plan=self.plan, answering_index=start + offset,
                                exchange_id=10 + offset, revision=1)

    def status(self, question):
        return self.ledger.coverage(question).status


class TestNoticeTurnLevel(unittest.TestCase):
    """MF1 / MF5 / N2: any other duration, a late correction, a qualifier, a
    served notice or a join-after-an-event anywhere in the TURN asks."""

    def test_asks(self):
        for text in (
            "I'm an immediate joiner. But I need 15 days.",
            "I'm an immediate joiner. I'll need fifteen days though to wrap things up.",
            "My notice period is 30 days. Officially it is 90 days.",
            "Notice period is 30 days. They will release me only after 60 days.",
            "Notice period is 60 days. Sorry, 90.",
            "Notice period is 30 days, 45 max.",
            "Notice period around 30 days.",
            "Notice period is like 30 days or so.",
            "My notice period is 30 days, extendable.",
            "Notice period is 30 days, buyout possible.",
            "I am serving notice period, 30 days.",
            "I'm on notice, 20 days to go.",
            "Bonus comes in March, I can join after that, notice is 30 days.",
            "Notice period hai 30 din ka.",
            "I can join in two days for the training.",
            "My notice period is two months, my company will buy out only one.",
        ):
            with self.subTest(text=text):
                got = ea.extract(ea.NOTICE, text)
                self.assertNotEqual(getattr(got, "decision", None), "map", got)

    def test_still_maps(self):
        for text, span in (
            ("My notice period is 30 days, that is one month.", "30 days"),
            ("My notice period is 30 days, so I can join next month.", "30 days"),
            ("Yes sure, I'm an immediate joiner, no issues.", "immediate joiner"),
            ("I will be able to join after 2 months.", "2 months"),
            ("If I get selected, I can join within 15 days.", "15 days"),
            # A pay "negotiable" elsewhere in the turn is about pay (e0995421 family).
            ("I'm expecting 6 LPA, negotiable, and I can join immediately.", "join immediately"),
        ):
            with self.subTest(text=text):
                got = ea.extract(ea.NOTICE, text)
                self.assertEqual((got.decision, got.span), ("map", span))

    def test_e0995421_filler_i_mean_is_not_a_correction(self):
        text = ("So I am looking out for uh 16 LPA if the location is in Bangalore. And um I'm open "
                "to join immediately and uh negotiation provided with the role uh if I mean the "
                "leadership role.")
        self.assertEqual(ea.extract(ea.NOTICE, text).decision, "map")


class TestExpectedTurnLevel(unittest.TestCase):
    def test_asks(self):
        for text in (
            "Expecting 6 LPA. Currently 4.5.",
            "My ask is 6 LPA for the first year, 8 from second year.",
            "My expected is 5 lakh fixed, plus incentives.",
            "Expecting 6 LPA, but I need to discuss with my family.",
            "I am expecting 60 LPA.",
            "I'm looking for 6 lakh. Sorry, 7 lakh.",
        ):
            with self.subTest(text=text):
                got = ea.extract(ea.EXPECTED_CTC, text)
                self.assertNotEqual(getattr(got, "decision", None), "map", got)

    def test_current_with_expected_hike_still_maps(self):
        # a1b83da8 shape: the current CTC (labelled, with its unit) is neutral.
        got = ea.extract(ea.EXPECTED_CTC, "My current CTC is 4 LPA and I'm expecting a 30 percent hike.")
        self.assertEqual(got.decision, "map")


class TestLocationTurnLevel(unittest.TestCase):
    """MF4 / MF10 / N1 / N3."""

    def test_asks(self):
        for text in (
            "I'm living in Koramangala till this month end.",
            "I live in Koramangala. Uh I mean I used to.",
            "I live in Mysore road.",
            "I live in Mysore road, Bangalore.",
            "I stay near Koramangala, about 20 km away.",
            "I live in Hebbal or Yelahanka, near the airport.",
            "I am based out of Bangalore but currently in Chennai.",
            "I'm staying in Hyderabad. Relocation is difficult.",
            "I live in Bangalore, Koramangala and Whitefield both, I have two houses.",
            "I live in Bangalore outskirts, Hosur actually.",
            "I'm staying in Koramangala. Actually I recently moved to Whitefield.",
        ):
            with self.subTest(text=text):
                got = ea.extract(ea.LOCATION, text, city=CITY)
                self.assertNotEqual(getattr(got, "decision", None), "map", got)
        got = ea.extract(ea.LOCATION, "I live in Pune Camp area.", city="pune")
        self.assertNotEqual(getattr(got, "decision", None), "map", got)

    def test_away_with_a_clear_relocation_answer_maps_in_full(self):
        for text in ("I'm staying in Hyderabad, and I'm fine moving to Bangalore.",
                     "Right now I am living in Chennai, but I'm ready to relocate to Bangalore."):
            with self.subTest(text=text):
                got = ea.extract(ea.LOCATION, text, city=CITY)
                self.assertEqual((got.decision, got.category, got.parts),
                                 ("map", "away_city", frozenset({"relocation"})), got)

    def test_day_shift_answers_with_a_residence_map(self):
        for text, token in (
            ("Yes, day shifts are fine, I'm staying in Koramangala.", "koramangala"),
            ("Day shift is okay for me, I stay in Koramangala.", "koramangala"),
            ("Yes I have done day shifts, I am staying in BTM Layout so office is close.", "btm"),
            ("I live in Koramangala, so commute is not a problem.", "koramangala"),
            ("I stay in Koramangala, it's near the office.", "koramangala"),
            ("I used to live in Chennai, now I stay in Koramangala.", "koramangala"),
        ):
            with self.subTest(text=text):
                got = ea.extract(ea.LOCATION, text, city=CITY)
                self.assertEqual((got.decision, got.category), ("map", "local_area"), got)
                self.assertIn(token, got.span.casefold())


class TestLaterContest(_LedgerCase):
    """MF2 / MF3: a later turn that corrects or moves away contests the value."""

    def test_later_corrections_contest(self):
        for first, later, question in (
            ("My notice period is 30 days.", "Sorry, it's 60.", "q8"),
            ("My notice period is 30 days.", "Actually I checked, it's two months.", "q8"),
            ("My notice period is 30 days.", "They told me yesterday they extended it.", "q8"),
            ("I'm an immediate joiner.", "But I'd need 15 days to wrap up.", "q8"),
            ("I stay in Koramangala.", "Uh, not Koramangala, I meant Kammanahalli.", "q9"),
            ("I stay in Koramangala.", "That was my old place, I used to live there.", "q9"),
            ("I stay in Koramangala.", "Actually I recently moved to Whitefield.", "q9"),
            ("I stay in Koramangala.", "I shifted to Whitefield last month.", "q9"),
            ("I stay in Koramangala.", "My family is in Chennai, I'll be going back there.", "q9"),
            ("I'm expecting 6 LPA, negotiable.", "Actually make that 7.", "q7"),
            ("I'm expecting 6 LPA, negotiable.", "Not negotiable actually.", "q7"),
            ("I'm expecting 6 LPA, negotiable.", "Sorry I meant 6 lakhs in hand monthly, no, 60 thousand.", "q7"),
        ):
            with self.subTest(first=first, later=later):
                self.setUp()
                self.turns(first, later)
                question = {"q7": self.q7, "q8": self.q8, "q9": self.q9}[question]
                self.assertEqual(self.status(question), ea.NONE)

    def test_neutral_later_turns_keep_the_value(self):
        self.turns("I stay in Koramangala.", "I got married and shifted to Bangalore, I believe in stability.",
                   "Sorry, can you repeat the question?", "I sold courses for two years.")
        self.assertEqual(self.status(self.q9), ea.FULL)
        self.setUp()
        self.turns("My notice period is 30 days.", "My current CTC is 4 LPA.")
        self.assertEqual(self.status(self.q8), ea.FULL)

    def test_a_later_correction_after_the_skip_is_acknowledged(self):
        self.turns("I stay in Koramangala.")
        self.ledger.note_skipped(self.q9, 20)
        self.ledger.observe("Uh, not Koramangala, I meant Kammanahalli.", plan=self.plan,
                            answering_index=9, exchange_id=21, revision=1)
        label, span = self.ledger.take_correction()
        self.assertEqual(label, "where they live")
        self.assertIn("Kammanahalli", span)


class TestSayBackFidelity(unittest.TestCase):
    def test_plan_city_and_aliases_are_allowed_for_a_local_answer(self):
        place = [ea.SayBack(ea.LOCATION, "I stay in Whitefield")]
        for clause in ("Got it, you're staying in Whitefield, Bangalore.",
                       "and you're in Whitefield in Bengaluru.",
                       "Got it, you're staying in Koramangala in Bangalore"):
            facts = place if "Whitefield" in clause else [ea.SayBack(ea.LOCATION, "I'm staying in Koramangala")]
            with self.subTest(clause=clause):
                self.assertFalse(ea.sayback_mismatch(clause, facts))
        away = [ea.SayBack(ea.LOCATION, "I'm staying in Hyderabad")]
        self.assertTrue(ea.sayback_mismatch("So you're staying in Bangalore,", away))
        # The role's city as a relocation destination is not a residence claim.
        self.assertFalse(ea.sayback_mismatch(
            "Got it, you're in Hyderabad and open to relocating to Bangalore,", away))
        self.assertTrue(ea.sayback_mismatch(
            "Got it, you recently moved to Whitefield,", [ea.SayBack(ea.LOCATION, "I stay in Koramangala")]))

    def test_role_facts_are_never_judged(self):
        place = [ea.SayBack(ea.LOCATION, "I stay in Whitefield")]
        self.assertFalse(ea.sayback_mismatch("The office is in Koramangala,", place))
        self.assertFalse(ea.sayback_mismatch("Our branch is near Koramangala.", place))
        self.assertTrue(ea.sayback_mismatch("and you're staying near our Koramangala office.", place))

    def test_equal_durations_in_other_units_pass(self):
        notice = [ea.SayBack(ea.NOTICE, "30 days")]
        for clause in ("Noted, one month's notice,", "Noted, a month,", "So thirty days,"):
            with self.subTest(clause=clause):
                self.assertFalse(ea.sayback_mismatch(clause, notice))
        self.assertTrue(ea.sayback_mismatch("Noted, two months,", notice))
        self.assertTrue(ea.sayback_heard("Noted, a month. " + h.Q9, [(ea.NOTICE, "30 days")]))
        self.assertFalse(ea.sayback_heard("Noted. " + h.Q9, [(ea.NOTICE, "30 days")]))

    def test_check_only_guard_keeps_the_answer_to_the_candidates_question(self):
        check = phone._m036_sayback_check((ea.sayback_facts([(ea.LOCATION, "I stay in Whitefield")]),
                                           "Where is the office located?"))
        guard = phone.phone_warm_facts.PhoneWarmAckGuard(set(), objective=h.Q10, extra_check=check,
                                                         only_extra=True)
        reply = ("The office is in Koramangala, near Forum mall. And you're staying in Whitefield, "
                 "noted. " + h.Q10)
        out = "".join(guard.feed(reply[i:i + 4]) for i in range(0, len(reply), 4)) + guard.flush()
        self.assertEqual(out, reply)


class TestPartialHonesty(_LedgerCase):
    """MF9 / N7: a non-answer never answers the asked part; the valve needs the part's object."""

    def test_declines_and_hedges_do_not_answer(self):
        self.turns("I'm comfortable, but currently I'm staying in Hyderabad.")
        self.ledger.arm_partial(self.q9, self.ledger.coverage(self.q9))
        for text in ("No, I'm not sure.", "No idea yet.", "Hmm, no, let me think.",
                     "Yes, but can I tell you later?"):
            with self.subTest(text=text):
                self.assertFalse(self.ledger.partial_answered(self.q9, text))
        self.assertTrue(self.ledger.partial_answered(self.q9, "Yeah, obviously."))
        self.assertTrue(self.ledger.partial_answered(self.q9, "No, I can't relocate."))

    def test_the_valve_needs_the_parts_own_object(self):
        self.turns("I'm expecting a 30 percent hike.", start=0)
        self.ledger.arm_partial(self.q7, self.ledger.coverage(self.q7))
        self.assertFalse(self.ledger.partial_ask_delivered(self.q7, "Got it. Are you open to sharing more?"))
        self.assertTrue(self.ledger.partial_ask_delivered(
            self.q7, "Got it, a 30 percent hike. How open are you to negotiating that?"))
        self.assertTrue(self.ledger.partial_ask_delivered(
            self.q7, "Got it. Is there any flexibility on that?"))


class TestRearmAndDispute(_LedgerCase):
    def test_an_unheard_sayback_survives_one_turn_that_is_not_a_plain_advance(self):
        self.ledger.arm_sayback([(ea.LOCATION, "I stay in Koramangala")], 4)
        self.assertEqual(self.ledger.on_new_turn(5, prior_first_audio=False), "sayback_unheard")
        self.assertIsNone(self.ledger.on_new_turn(6, prior_first_audio=False))  # an S06 repeat turn
        self.assertEqual(self.ledger.take_rearm(), [(ea.LOCATION, "I stay in Koramangala")])
        self.assertEqual(self.ledger.take_rearm(), [])

    def test_a_dispute_right_after_a_played_sayback(self):
        facts = [(ea.LOCATION, "I'm staying in Koramangala")]
        line = "Got it, you're staying in Koramangala. " + h.Q10
        for text, expected in (
            ("No, that's not right, I moved last week.", (ea.LOCATION,)),
            ("Actually, not Koramangala, Whitefield.", (ea.LOCATION,)),
            ("That's wrong, I live in HSR Layout now.", (ea.LOCATION,)),
            ("No, I handled data science courses.", None),
            ("No, I have not sold tech courses.", None),
            ("Yes, Koramangala. I handled data science courses.", None),
        ):
            with self.subTest(text=text):
                ledger = ea.EarlyAnswerLedger()
                ledger.arm_sayback(facts, 4)
                self.assertEqual(ledger.on_new_turn(5, prior_first_audio=True, delivered_line=line),
                                 "sayback_played")
                got = ledger.dispute_check(text, 5)
                self.assertEqual(None if got is None else tuple(k for k, _ in got.facts), expected)
        ledger = ea.EarlyAnswerLedger()
        ledger.arm_sayback(facts, 4)
        ledger.on_new_turn(5, prior_first_audio=True, delivered_line=line)
        self.assertFalse(ledger.dispute_check("No, that's not right, I moved last week.", 5).has_value)
        self.assertTrue(ledger.dispute_check("No, I live in Whitefield now.", 5).has_value)
        self.assertIsNone(ledger.dispute_check("No, that's not right.", 6))  # a later exchange
        # Unheard (never played): no dispute window.
        ledger = ea.EarlyAnswerLedger()
        ledger.arm_sayback(facts, 4)
        ledger.on_new_turn(5, prior_first_audio=False)
        self.assertIsNone(ledger.dispute_check("No, that's not right.", 5))


if __name__ == "__main__":
    unittest.main()
