"""S13 model-worded follow-ups inside the whole bundle (integration 4c).

The real native coordinator on the S12 virtual clock, every voice child on
(S13 at its default ``PHONE_FOLLOWUP_WORDING=model``), synthetic generic
phrases only, no providers. The scripted bot lines stand in for the model's
own words; they are never evidence of what the model says.

* ONE missing-part table: S23's partial ask describes the remaining part with
  S13's ``PART_LABEL`` rows (filled from the plan question), never a copy.
* S13 abstains on the part S23 has just asked as its partial ask: the
  candidate is never asked the same part twice (model and fixed wording).
* S20: a drifted model-worded follow-up spends exactly the one follow-up
  (one ``s13_followup`` record) and nothing else, the same as a delivered one.
"""
from __future__ import annotations

import ast
import unittest
from pathlib import Path

import phone_early_answers as ea
import phone_question_slots as slots
from tests import m036_early_answer_harness as h
from tests.test_m036_early_answers_flow import _script
from tests.test_m036_early_answers_integration import _Integration

VOICE = Path(__file__).resolve().parents[1]
FIXED = {**h.ON, "PHONE_FOLLOWUP_WORDING": "fixed"}
#: The expected hike said with the current CTC (S23's partial q7 shape).
EARLY_Q6 = "My current CTC is 4 LPA and I'm expecting a 30 percent hike."
#: A model-worded partial ask that names the CTC and asks the remaining part.
PARTIAL_LINE = ("Got it, a 30 percent hike on your expected annual CTC. And how open are you to "
                "negotiating that number if an offer comes through?")
#: A reply to the partial ask that gives no stance.
NO_STANCE = "6 LPA."
#: M036 S26 is not this suite's subject: its pins run with S26 off; the
#: S26-on run is checked separately below (the stance is still asked once).
S26_OFF = {**h.ON, "PHONE_DOUBT_PART_ASK": "off"}


def _categories(result, error_type):
    return [dict(log[1]).get("error_category") for log in result["logs"]
            if dict(log[1]).get("error_type") == error_type]


class TestOneMissingPartTable(unittest.TestCase):
    def test_s23_part_text_is_the_s13_part_label(self):
        for question, parts in ((h.Q7, {"stance": "q7.stance"}),
                                (h.Q9, {"area": "q9.area", "relocation": "q9.relocation"})):
            objective = ea.objective_of(question)
            resolved = slots.resolve_question_spec(question)
            for part, slot_key in parts.items():
                with self.subTest(slot=slot_key):
                    label = slots.part_label(resolved, slot_key)
                    self.assertIsNotNone(label)
                    self.assertEqual(objective.part_text(part), label)
        self.assertEqual(ea.objective_of(h.Q7).part_text("stance"),
                         "how open they are to negotiating that expected CTC")
        self.assertEqual(ea.objective_of(h.Q9).part_text("area"), "which part of Bangalore they live in")
        self.assertEqual(ea.objective_of(h.Q9).part_text("relocation"),
                         "whether they are willing to relocate to Bangalore")

    def test_s23_holds_no_copy_of_a_part_description(self):
        tree = ast.parse((VOICE / "phone_early_answers.py").read_text(encoding="utf-8"))
        literals = [node.value for node in ast.walk(tree)
                    if isinstance(node, ast.Constant) and isinstance(node.value, str)]
        for template in slots.PART_LABEL.values():
            # Every placeholder-free piece of the row (a recogniser of the
            # plan question's own words, such as "which part of the city",
            # is not a description).
            pieces = [p.strip() for p in template.replace("}", "{").split("{")[::2] if p.strip()]
            for literal in literals:
                with self.subTest(label=template):
                    self.assertFalse(all(piece in literal for piece in pieces), literal)

    def test_a_city_the_label_cannot_fill_is_asked_normally(self):
        # No city group in the plan question: S23 has no partial objective.
        self.assertIsNone(ea.objective_of(
            "Where do you currently live, and are you willing to relocate if needed?"))


class TestS13AbstainsOnS23PartialAsk(_Integration):
    def _call(self, profile, q7_reply):
        script = _script({h.Q6: EARLY_Q6, h.Q7: [q7_reply, "Yes, it is negotiable."]})
        return self.run_call(profile, script, lines={5: PARTIAL_LINE})

    def test_the_rider_names_the_remaining_part_with_the_shared_label(self):
        on = self._call(h.ON, "Yes, it is negotiable.")
        riders = self.riders(on)
        self.assertEqual(len(riders), 1)
        self.assertIn("(how open they are to negotiating that expected CTC)", riders[0])

    def test_a_reply_without_the_stance_is_not_asked_that_part_again(self):
        for name, profile in (("model", S26_OFF), ("fixed", {**FIXED, "PHONE_DOUBT_PART_ASK": "off"})):
            with self.subTest(wording=name):
                on = self._call(profile, NO_STANCE)
                s13 = _categories(on, "phone_general_followup")
                self.assertIn("skip_partial", self.early(on))
                self.assertNotIn("general_hold", s13)
                self.assertIn("general_early_partial_asked", s13)
                # The stance was asked once (the partial ask), never again.
                stance = [t for t in on["trace"] if "negotiat" in (t.get("delivered") or "").casefold()]
                self.assertEqual(len(stance), 1, [t.get("delivered") for t in on["trace"]])
                q7 = [c for c in on["commits"] if c["key"] == "q7"]
                self.assertEqual(len(q7), 1)
                self.assertEqual(on["ledger_records"], [])

    def test_with_s26_on_the_stance_is_still_asked_once(self):
        """M036 S26 on: the S23 / S13 abstention is unchanged (the stance is asked
        once); the script's later off-topic line on q10 ('I stay in ...',
        the q9 answer arriving on q10) gets S26's one part-ask, nothing else."""
        on = self._call(h.ON, NO_STANCE)
        s13 = _categories(on, "phone_general_followup")
        self.assertNotIn("general_hold", s13)
        self.assertIn("general_early_partial_asked", s13)
        stance = [t for t in on["trace"] if "negotiat" in (t.get("delivered") or "").casefold()]
        self.assertEqual(len(stance), 1)
        self.assertEqual([r[:2] for r in on["ledger_records"]], [("s26_doubt", "q10")])

    def test_without_s23_the_follow_up_is_still_asked(self):
        # Control: the abstention is S23's partial ask only. S23 off, the same
        # amount-only q7 answer still gets S13's one follow-up.
        script = _script({h.Q7: [NO_STANCE, "Yes, it is negotiable."]})
        off = self.run_call(h.CHILD_OFF, script)
        s13 = _categories(off, "phone_general_followup")
        self.assertIn("general_hold", s13)
        self.assertNotIn("general_early_partial_asked", s13)


class TestS20SpendsOneFollowupOnDrift(_Integration):
    CALLS_ONLY = "Roughly one hundred and twenty calls a day."

    def _call(self, line):
        script = _script({h.Q3: [self.CALLS_ONLY, "About three hours."]})
        return self.run_call(h.ON, script, lines={2: line})

    def test_a_drifted_model_followup_spends_exactly_the_one_followup(self):
        delivered = self._call("Got it. And how much talk time did you average in a day?")
        self.assertEqual(_categories(delivered, "phone_general_followup").count("general_followup_delivered"), 1)
        for reason, line in (("other_part", "Got it. And how many calls was that per day?"),
                             ("no_question", "Thanks for sharing that with me."),
                             ("guessed_figure", "So about four hours of talk time then?")):
            with self.subTest(reason=reason):
                drift = self._call(line)
                s13 = _categories(drift, "phone_general_followup")
                self.assertEqual(s13.count("general_hold"), 1)
                self.assertIn("general_followup_drift", s13)
                reasons = [dict(log[1]).get("rejection_reason") for log in drift["logs"]
                           if dict(log[1]).get("error_category") == "general_followup_drift"]
                self.assertEqual(reasons, [reason])
                q3 = [r for r in drift["ledger_records"] if r[1] == "q3"]
                self.assertEqual([r[0] for r in q3], ["s13_followup"])
                self.assertEqual(drift["ledger_records"], delivered["ledger_records"])
                self.assertEqual(drift["ledger_recovery"], delivered["ledger_recovery"])
                for key in ("answer_reasks", "interrupt_reasks", "drift", "continuations", "keys"):
                    self.assertEqual(drift[key], delivered[key], key)
                self.assertEqual([c["key"] for c in drift["commits"]], [c["key"] for c in delivered["commits"]])
                # No re-ask: the line after the follow-up's reply is q4's ask.
                self.assertIn(h.Q4, drift["trace"][3]["delivered"])


if __name__ == "__main__":
    unittest.main()
