"""S13 per-question slot specs (pure module). Synthetic text only."""
from __future__ import annotations

import copy
import dataclasses
import unittest

import phone
import phone_question_slots as slots
from tests.test_m036_general_followups import CHALLENGE, CONTROLS, CUSTOM_Q, Q

#: Variants seen in production plans that must resolve to the same shape.
VARIANTS = {
    "q6.current_ctc": "What is your current annual CTC, including any variable pay?",
    "q8.notice_open": ("What is your notice period, and if things move ahead, would you be able "
                       "to join immediately or need some time?"),
    "q8.notice_open#2": "What is your notice period, and how soon could you join if things move ahead?",
    "q4.shifts_office": ("Have you worked day shifts before, and would you be comfortable working "
                         "them from the HSR Layout Bangalore office?"),
}
UNSUPPORTED = (
    CUSTOM_Q,
    "At Simplilearn, what was the most frequent reason prospective students hesitated to enroll?",
    "You used LeadSquared CRM at Infinity Learn; how did you use its pipeline features?",
    "Your last three roles each lasted six months or less; what would make you stay longer?",
    "What is your notice period?",
    "",
    None,
)


def resolve(shape):
    return slots.resolve_question_spec(Q[shape])


class TestSignatures(unittest.TestCase):
    def test_all_ten_template_shapes_resolve_by_text_not_index(self):
        expected = {
            "q1": "q1.intro", "q2": "q2.results", "q3": "q3.talk_calls",
            "q4": "q4.shifts_office", "q5": "q5.tenure", "q6": "q6.current_ctc",
            "q7": "q7.expected_ctc", "q8": "q8.notice_dated", "q9": "q9.location",
            "q10": "q10.products_tech",
        }
        for shape, spec_id in expected.items():
            with self.subTest(shape=shape):
                spec, _ = resolve(shape)
                self.assertEqual(spec.spec_id, spec_id)
                self.assertEqual(spec.version, slots.SPEC_VERSION)
        for spec_id, text in VARIANTS.items():
            with self.subTest(variant=spec_id):
                self.assertEqual(slots.resolve_question_spec(text)[0].spec_id, spec_id.split("#")[0])
        # Whitespace and curly quotes do not change the signature.
        self.assertIsNotNone(slots.resolve_question_spec("  " + Q["q3"].replace(" ", "  ") + " "))

    def test_unsupported_candidate_specific_questions_get_no_spec(self):
        for text in UNSUPPORTED:
            with self.subTest(text=text):
                self.assertIsNone(slots.resolve_question_spec(text))
                self.assertIsNone(slots.select_missing_slot(
                    slots.resolve_question_spec(text), ["Around 120 calls daily."]))

    def test_specs_are_immutable_and_never_rewrite_the_question(self):
        original = copy.deepcopy(Q)
        resolved = resolve("q4")
        slots.select_missing_slot(resolved, ["Yes, I have worked day shifts before."])
        slots.followup_ask(resolved, "q4.office_ok")
        self.assertEqual(Q, original)
        spec = resolved[0]
        with self.assertRaises(dataclasses.FrozenInstanceError):
            spec.spec_id = "x"  # type: ignore[misc]
        self.assertIsInstance(spec.slots, tuple)

    def test_every_askable_slot_has_one_wording_row_and_nothing_else_does(self):
        askable = {
            spec.spec_id.split(".")[0] + "." + slot.slot_id
            for spec in slots.QUESTION_SPECS for slot in spec.slots if slot.askable
        }
        self.assertEqual(askable, set(slots.FOLLOWUP_WORDING))
        # Single-part asks never get a general follow-up.
        for shape in ("q1", "q6"):
            self.assertFalse(any(slot.askable for slot in resolve(shape)[0].slots))


class TestWording(unittest.TestCase):
    def test_each_wording_is_one_warm_question_that_passes_the_objective_guard(self):
        for spec in slots.QUESTION_SPECS:
            shape = spec.spec_id.split(".")[0]
            question = Q.get(shape) if spec.spec_id != "q8.notice_open" else VARIANTS["q8.notice_open"]
            resolved = slots.resolve_question_spec(question)
            for slot in spec.slots:
                if not slot.askable:
                    continue
                key = shape + "." + slot.slot_id
                with self.subTest(slot=key):
                    full, ask = slots.followup_ask(resolved, key)
                    self.assertEqual(full, slots.FOLLOWUP_LEAD + " " + ask)
                    self.assertEqual(phone.phone_generated_question_act_count(full), 1)
                    self.assertTrue(phone.phone_generated_objective_covered(full, question))
                    self.assertTrue(slots.delivery_contract_met(resolved, question),
                                    "the plan question itself meets its delivery contract")
                    self.assertNotIn("{", full)
                    self.assertNotRegex(full, r"\d")

    def test_placeholders_come_only_from_the_plan_question(self):
        office = slots.followup_ask(slots.resolve_question_spec(VARIANTS["q4.shifts_office"]),
                                    "q4.office_ok")[0]
        self.assertIn("HSR Layout Bangalore office", office)
        city = slots.followup_ask(resolve("q9"), "q9.area")[0]
        self.assertIn("Bangalore", city)
        self.assertIsNone(slots.followup_ask(resolve("q3"), "q3.unknown"))

    def test_dated_notice_follow_up_never_mentions_the_stored_date(self):
        resolved = resolve("q8")
        self.assertEqual(slots.select_missing_slot(resolved, ["Yes, I can start by then."]),
                         "q8.notice")
        full, _ = slots.followup_ask(resolved, "q8.notice")
        self.assertNotRegex(full.lower(), r"november|10th|start by|date")
        status = slots.evaluate_slots(resolved, ["30 days."])["availability"].status
        self.assertEqual(status, slots.NOT_APPLICABLE, "the removed date is never evidence")


class TestSlotEvaluation(unittest.TestCase):
    def select(self, shape, *fragments):
        return slots.select_missing_slot(resolve(shape), list(fragments))

    def status(self, shape, slot, *fragments):
        return slots.evaluate_slots(resolve(shape), list(fragments))[slot].status

    def test_challenge_bank_selects_exactly_the_labelled_part(self):
        for shape, reply, slot, _answer in CHALLENGE:
            with self.subTest(shape=shape, reply=reply):
                self.assertEqual(self.select(shape, reply), slot)

    def test_controls_abstain(self):
        for shape, reply in CONTROLS:
            with self.subTest(shape=shape, reply=reply):
                self.assertIsNone(self.select(shape, reply))

    def test_half_and_complete_answers(self):
        self.assertEqual(self.select("q3", "Around 120 calls daily."), "q3.talk_time")
        self.assertIsNone(self.select("q3", "Around 120 calls daily.", "And three hours talk time."))

    def test_bare_yes_is_scoped_only_to_one_clear_binary_part(self):
        self.assertEqual(self.select("q10", "Yes"), "q10.products")
        self.assertEqual(self.select("q9", "Yes"), "q9.area")
        self.assertEqual(self.status("q10", "tech", "Yes"), slots.ANSWERED)

    def test_ambiguous_compound_yes_abstains(self):
        for reply in ("Yes", "No", "Yes sir", "Haan", "Yes, I'm comfortable with that."):
            with self.subTest(reply=reply):
                self.assertIsNone(self.select("q4", reply))
                self.assertIn(slots.UNCERTAIN, (self.status("q4", "prior_day_shift", reply),
                                                self.status("q4", "office_ok", reply)))

    def test_q1_never_asks_for_more_autobiography(self):
        for reply in ("I am Ravi.", "Hi, I'm a counsellor.", "I worked in sales for 2 years."):
            self.assertIsNone(self.select("q1", reply))

    def test_q3_calls_supplied_talk_time_missing(self):
        self.assertEqual(self.status("q3", "talk_time", "I handle 120 calls."), slots.DEFINITELY_MISSING)
        self.assertEqual(self.status("q3", "call_count", "I handle 120 calls."), slots.ANSWERED)

    def test_q4_prior_shifts_versus_office_acceptance(self):
        self.assertEqual(self.select("q4", "No, I've only done night shifts so far."), "q4.office_ok")
        self.assertEqual(self.select("q4", "The Koramangala office works for me."),
                         "q4.prior_day_shift")
        self.assertIsNone(self.select("q4", "Day shifts are fine, I'm okay with that."))

    def test_q7_amount_versus_negotiability(self):
        self.assertEqual(self.select("q7", "Expected is 8 lakhs."), "q7.stance")
        self.assertEqual(self.select("q7", "Negotiable."), "q7.amount")
        self.assertIsNone(self.select("q7", "As per company standards, and I'm flexible."))
        self.assertIsNone(self.select("q7", "Whatever the company offers."), "a deferral is no gap")

    def test_q9_local_area_or_relocation_never_both(self):
        local = slots.evaluate_slots(resolve("q9"), ["Yes"])
        self.assertEqual((local["area"].status, local["relocation"].status),
                         (slots.DEFINITELY_MISSING, slots.NOT_APPLICABLE))
        away = slots.evaluate_slots(resolve("q9"), ["No, I'm in Pune."])
        self.assertEqual((away["area"].status, away["relocation"].status),
                         (slots.NOT_APPLICABLE, slots.DEFINITELY_MISSING))
        self.assertIsNone(self.select("q9", "I'm from Bangalore but currently in Pune."))
        self.assertEqual(self.select("q9", "I'm not in Bangalore."), "q9.relocation")

    def test_q10_one_clear_example_satisfies_both(self):
        self.assertIsNone(self.select("q10", "I sold data science courses."))
        self.assertIsNone(self.select("q10", "I sold Python and UPSC courses."))

    def test_declined_or_deferred_parts_are_never_asked(self):
        for shape, reply in (
            ("q3", "120 calls, talk time I'd rather not say."),
            ("q7", "Expected is 8 lakhs, negotiation I'll discuss later."),
            ("q5", "I stayed 2 years, the reason is confidential."),
            ("q9", "Yes, the area is private."),
            ("q10", "UPSC courses, and I don't want to discuss the rest."),
        ):
            with self.subTest(reply=reply):
                self.assertIsNone(self.select(shape, reply))

    def test_answered_elsewhere_in_the_exchange_with_provenance(self):
        resolved = resolve("q3")
        fragments = ["I handle around 120 calls daily.", "Talk time is about three hours."]
        result = slots.evaluate_slots(resolved, fragments)
        self.assertEqual(result["call_count"].evidence[0], 0)
        self.assertEqual(result["talk_time"].evidence[0], 1)
        index, start, end = result["talk_time"].evidence
        self.assertIn("talk time", fragments[index][start:end].lower())
        self.assertIsNone(slots.select_missing_slot(resolved, fragments))

    def test_split_final_correction_reads_every_fragment(self):
        resolved = resolve("q7")
        self.assertEqual(slots.select_missing_slot(resolved, ["Expected is 8 lakhs."]), "q7.stance")
        self.assertIsNone(slots.select_missing_slot(
            resolved, ["Expected is 8 lakhs.", "Sorry, 9 lakhs, and it is negotiable."]))

    def test_garbled_numeric_ambiguity_abstains(self):
        for shape, reply in (("q3", "Around 150 and 3."), ("q3", "120 calls and 3."),
                             ("q7", "Fifteen."), ("q7", "Eight nine."), ("q8", "Yes 30")):
            with self.subTest(reply=reply):
                self.assertIsNone(self.select(shape, reply))

    def test_a_question_back_or_empty_input_abstains(self):
        self.assertIsNone(self.select("q3", "120 calls a day, is that okay?"))
        self.assertIsNone(self.select("q3"))
        self.assertIsNone(self.select("q3", "", "   "))
        self.assertIsNone(slots.select_missing_slot(resolve("q3"), None))

    def test_at_most_one_part_and_mandatory_first(self):
        # Two mandatory parts missing (nothing answered) is not a half answer.
        self.assertIsNone(self.select("q9", "Hmm."))
        for shape, reply, _slot, _answer in CHALLENGE:
            chosen = self.select(shape, reply)
            self.assertIsInstance(chosen, str)
            self.assertEqual(chosen.count("."), 1)

    def test_delivery_contract(self):
        resolved = resolve("q3")
        self.assertFalse(slots.delivery_contract_met(resolved, "Thanks for sharing that with me."))
        self.assertFalse(slots.delivery_contract_met(resolved, ""))
        self.assertFalse(slots.delivery_contract_met(None, Q["q3"]))
        self.assertTrue(slots.delivery_contract_met(
            resolved, "Got it. How many calls did you make each day, and your talk time?"))
        # An acknowledgement mentioning calls is not the question clause.
        self.assertFalse(slots.delivery_contract_met(
            resolved, "Thanks for the calls detail. Where are you based?"))

    def test_response_answers_slot(self):
        resolved = resolve("q3")
        held = ["Around 120 calls daily."]
        self.assertTrue(slots.response_answers_slot(resolved, "q3.talk_time", held, "Three hours."))
        self.assertFalse(slots.response_answers_slot(resolved, "q3.talk_time", held, "Not sure."))
        self.assertFalse(slots.response_answers_slot(resolved, "q3.talk_time", held, "Mostly inbound."))
        self.assertTrue(slots.response_answers_slot(
            resolve("q4"), "q4.office_ok", ["Yes, I have worked day shifts."], "Yes, that's fine."))
        self.assertFalse(slots.response_answers_slot(None, "q3.talk_time", held, "Three hours."))

    def test_response_declines(self):
        self.assertTrue(slots.response_declines("I'd rather not say that."))
        self.assertFalse(slots.response_declines("About three hours."))
        self.assertFalse(slots.response_declines(None))


class TestReviewRoundFalsePositives(unittest.TestCase):
    def test_q2_answered_result_with_a_plain_verb_or_second_figure_abstains(self):
        resolved = resolve("q2")
        for reply in ("Target was 15 and I made 18.",
                      "My target was 10 admissions per month and I did 12.",
                      "My target was 20 sales a month, I used to do 25.",
                      "Target was 10 lakh revenue, I touched 12 lakh.",
                      "My target was 15, I got to 18.",
                      "Target 15, and 18 was mine."):
            with self.subTest(reply=reply):
                self.assertIsNone(slots.select_missing_slot(resolved, [reply], Q["q2"]))
        # One figure that is only the target still earns the result follow-up.
        for reply in ("My target was 10 admissions per month.",
                      "My target was one hundred and twenty calls."):
            with self.subTest(reply=reply):
                self.assertEqual(slots.select_missing_slot(resolved, [reply], Q["q2"]),
                                 "q2.actual_result")

    def test_q9_unknown_area_after_the_city_abstains(self):
        resolved = resolve("q9")
        for reply in ("I live in Bangalore, Kormangala.", "I live in Bangalore, Halasuru.",
                      "Yes I'm in Bangalore, Hoskote.", "Yes, Kormangala, Bangalore."):
            with self.subTest(reply=reply):
                self.assertIsNone(slots.select_missing_slot(resolved, [reply], Q["q9"]))
        for reply in ("Yes", "Yes, I live in Bangalore.", "Yeah I am in Bengaluru sir.",
                      "Yes, I am currently staying in Bangalore only."):
            with self.subTest(reply=reply):
                self.assertEqual(slots.select_missing_slot(resolved, [reply], Q["q9"]), "q9.area")

    def test_repeated_token_loops_stay_fast(self):
        import time
        loops = ("a " * 1000, "one two three four five six seven eight nine ten " * 40,
                 "one and " * 250, "a couple of a few " * 120, "12 " * 700, "talk time " * 200,
                 "x" * 2048)
        for key in ("q2", "q3", "q4", "q5", "q7", "q8", "q9", "q10"):
            resolved = resolve(key)
            for text in loops:
                with self.subTest(key=key, text=text[:12]):
                    start = time.perf_counter()
                    slots.select_missing_slot(resolved, [text[:2048]], Q[key])
                    slots.response_answers_slot(resolved, key + ".x", [text[:2048]], text[:2048])
                    self.assertLess(time.perf_counter() - start, 0.1)
        # The merged-text ceiling (8000 characters) is bounded too.
        start = time.perf_counter()
        slots.select_missing_slot(resolve("q3"), ["a " * 4000], Q["q3"])
        self.assertLess(time.perf_counter() - start, 0.1)

    def test_loop_collapse_keeps_real_figures(self):
        resolved = resolve("q3")
        self.assertIsNone(slots.select_missing_slot(
            resolved, ["One hundred and twenty calls and two and a half hours."], Q["q3"]))
        self.assertEqual(slots.select_missing_slot(
            resolved, ["One hundred and twenty five calls a day."], Q["q3"]), "q3.talk_time")


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
