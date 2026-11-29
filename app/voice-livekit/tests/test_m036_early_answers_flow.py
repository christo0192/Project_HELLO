"""S23 early-answer mapping through the REAL native coordinator (virtual clock).

Synthetic generic phrases only. Shapes come from real evidence (anonymised):
a location said while answering the day-shift question (5acba9be), a notice
answer given to the pay question (the F3 trigger), an expected hike said with
the current CTC (a1b83da8), the city without the area (df23c6fd), the same-turn
notice skip the inherited rule already makes (e0995421).
"""
from __future__ import annotations

import unittest

import phone
import phone_early_answers as ea
from tests import m036_early_answer_harness as h

PLAIN = h.PLAIN
#: Stand-ins for the model's own words on the say-back turn (the harness
#: otherwise delivers the verbatim fallback, which never says the value).
SAYBACK_LINE = "Got it, 30 days, and you're staying in Koramangala. " + h.Q10


def _script(overrides):
    """The candidate's lines in plan order, with per-question overrides."""
    lines = []
    for question in h.PLAN:
        value = overrides.get(question, PLAIN[question])
        lines.extend(value if isinstance(value, list) else [value])
    return lines


class _Flow(h.EarlyAnswerFlow):
    def run_call(self, profile, script, **kwargs):
        async def scenario(clock):
            return await self.call(clock, None, script=script, **kwargs)
        return self.run_virtual(scenario, {**h.CONFIG, **profile})

    @staticmethod
    def asked(result, question):
        """Turns whose delivered bot line carried this plan question verbatim."""
        return [t for t in result["trace"] if question in (t.get("delivered") or "")]

    @staticmethod
    def early(result):
        return [dict(log[1]).get("error_category") for log in result["logs"]
                if dict(log[1]).get("error_type") == "phone_m036_early_answer"]

    @staticmethod
    def riders(result):
        return [i for t in result["trace"] for i in t["instructions"] if "already told" in i]


class TestFlagOffArms(_Flow):
    def test_master_off_and_prerequisite_off_equal_their_baselines(self):
        script = _script({h.Q4: "Yes, I have worked day shifts. I'm comfortable, I'm staying in Koramangala."})
        off = self.run_call(h.OFF, script)
        self.assertEqual(self.run_call(h.MASTER_OFF, script), off)
        s09_off = {**h.ON, "PHONE_WARM_FACTUAL_REPLIES": "off"}
        self.assertEqual(self.run_call(s09_off, script),
                         self.run_call({**s09_off, ea.FLAG: "off"}, script))
        self.assertEqual(self.early(off), [])
        # Baseline keeps the defect: the location question is asked again.
        self.assertTrue(self.asked(off, h.Q9))


class TestFullSkip(_Flow):
    def test_location_said_early_is_said_back_and_not_asked_again(self):
        script = _script({h.Q4: "Yes, I have worked day shifts. I'm comfortable, I'm staying in Koramangala.",
                          h.Q9: []})
        child_off = self.run_call(h.CHILD_OFF, script[:9] + [PLAIN[h.Q9], PLAIN[h.Q10]])
        self.assertTrue(self.asked(child_off, h.Q9))
        on = self.run_call(h.ON, script, lines={7: SAYBACK_LINE})
        self.assertEqual(self.asked(on, h.Q9), [])
        q8 = next(c for c in on["commits"] if c["key"] == "q8")
        self.assertEqual(q8["covered"], ["q9"])
        self.assertEqual(q8["disposition"], "asked_answered")
        self.assertNotIn("q9", [c["key"] for c in on["commits"]])
        self.assertIn("q10", [c["key"] for c in on["commits"]])
        rider = self.riders(on)
        self.assertEqual(len(rider), 1)
        self.assertIn('where they live: "I\'m staying in Koramangala"', rider[0])
        self.assertIn(h.Q10, rider[0])
        self.assertNotIn(h.Q9, rider[0])
        self.assertIn("skip_full", self.early(on))
        self.assertIn("sayback_played", self.early(on))
        # Every covered list is contiguous and short (the RPC's own rule).
        for commit in on["commits"]:
            self.assertLessEqual(len(commit["covered"]), 3)
        # S20 / repair budgets are untouched by a skip.
        self.assertEqual((on["answer_reasks"], on["interrupt_reasks"]), ({}, {}))

    def test_notice_given_to_the_pay_question_is_filed_to_notice(self):
        # F3: S07 holds the pay question ("noted"), the pay answer follows, and
        # the notice question is never asked: its value was already given.
        script = [PLAIN[q] for q in h.PLAN[:5]] + [
            "My notice period is 30 days.", "My current CTC is 4 LPA.",
            PLAIN[h.Q7], PLAIN[h.Q9], PLAIN[h.Q10]]
        on = self.run_call(h.ON, script, lines={7: "Thanks, and 30 days' notice noted. " + h.Q9})
        self.assertEqual(self.asked(on, h.Q8_OPEN), [])
        self.assertIn("sayback_played", self.early(on))
        q7 = next(c for c in on["commits"] if c["key"] == "q7")
        self.assertEqual(q7["covered"], ["q8"])
        self.assertIn("essential_hold", [dict(l[1]).get("error_category") for l in on["logs"]])
        self.assertTrue(any('their notice period: "30 days"' in r for r in self.riders(on)))
        child_off = self.run_call(h.CHILD_OFF, script[:8] + [PLAIN[h.Q8_OPEN]] + script[8:])
        self.assertTrue(self.asked(child_off, h.Q8_OPEN))

    def test_same_turn_notice_skip_is_kept(self):
        # e0995421 shape: the inherited rule skips the notice question on the
        # expected-CTC answer; S23 keeps that skip (M7).
        text = "I am expecting 6 LPA, open to negotiation, and um I'm open to join immediately."
        script = _script({h.Q7: text, h.Q8_OPEN: []})
        for profile in (h.CHILD_OFF, h.ON):
            with self.subTest(profile=profile[ea.FLAG]):
                result = self.run_call(profile, script)
                self.assertEqual(self.asked(result, h.Q8_OPEN), [])
                self.assertEqual(next(c for c in result["commits"] if c["key"] == "q7")["covered"], ["q8"])

    def test_a_refusal_narrows_the_inherited_skip(self):
        text = "I am expecting 6 LPA and I am open to negotiation. I cannot join immediately, my notice is two months."
        script = _script({h.Q7: text})
        on = self.run_call(h.ON, script)
        self.assertTrue(self.asked(on, h.Q8_OPEN))
        self.assertIn("inherited_vetoed", self.early(on))

    def test_hostile_mentions_never_skip(self):
        for text in ("I'm in Koramangala right now, just stepped out for a call.",
                     "I'm staying in Koramangala, but I'll be shifting to Pune next month.",
                     "During training I had to stay in Whitefield.",
                     "My last company had 90 days notice."):
            with self.subTest(text=text):
                on = self.run_call(h.ON, _script({h.Q4: text}))
                self.assertTrue(self.asked(on, h.Q9))
                self.assertTrue(self.asked(on, h.Q8_OPEN))
                self.assertFalse({"skip_full", "skip_partial"} & set(self.early(on)))
                self.assertEqual(self.riders(on), [])

    def test_a_tag_question_in_the_answer_still_skips(self):
        # 5acba9be shape: the notice answer carries an "okay?"; S09 stands aside
        # for a candidate question, the say-back check still runs alone.
        script = _script({h.Q4: "Yes. I'm staying in Koramangala.",
                          h.Q8_OPEN: "I'll be back on the 22nd, okay? My notice period is 30 days.",
                          h.Q9: []})
        on = self.run_call(h.ON, script, lines={7: SAYBACK_LINE})
        self.assertEqual(self.asked(on, h.Q9), [])
        self.assertIn("skip_full", self.early(on))

    def test_a_conflict_reply_turn_defers_the_skip(self):
        # A turn the conflict machinery owns never skips: the question is asked.
        script = _script({h.Q4: "Yes. I'm staying in Koramangala."})

        def conflict(agent):
            agent._conflict_reply_pending["value"] = True
        on = self.run_call(h.ON, script, before={7: conflict})
        step = on["trace"][7]
        self.assertFalse(any("already told" in i for i in step["instructions"]))
        self.assertIn(h.Q8_OPEN, step["delivered"])  # the owed question again

    def test_a_say_back_that_never_played_is_rearmed_once(self):
        # M9: the reply that carried the say-back was replaced (here by the
        # verbatim fallback, which never says the value): the next plain
        # reply carries the facts again, once.
        script = _script({h.Q4: "Yes. I'm staying in Koramangala.", h.Q9: []})
        on = self.run_call(h.ON, script, fragment=(7, "and I can start soon after that."))
        self.assertEqual(self.asked(on, h.Q9), [])
        self.assertEqual(self.early(on).count("sayback_unheard"), 1)
        riders = self.riders(on)
        self.assertEqual(len(riders), 2)
        self.assertIn('"I\'m staying in Koramangala"', riders[1])
        self.assertIn("any questions about the role", riders[1])

    def test_a_correction_after_the_skip_is_acknowledged_once(self):
        script = _script({h.Q4: "Yes. I'm staying in Koramangala.", h.Q9: [],
                          h.Q10: "Sorry, actually I live in HSR Layout. I handled data science courses."})
        on = self.run_call(h.ON, script)
        corrections = [i for t in on["trace"] for i in t["instructions"] if "just corrected" in i]
        self.assertEqual(len(corrections), 1)
        self.assertIn('"I live in HSR Layout"', corrections[0])
        self.assertIn("corrected_after_skip", self.early(on))


class TestLastKeySkip(_Flow):
    questions = h.PLAN[:9]

    def test_skipping_the_last_planned_question_leads_to_the_invite(self):
        script = [PLAIN[q] for q in h.PLAN[:3]] + [
            "Yes, I have worked day shifts. I'm staying in Koramangala.",
            PLAIN[h.Q5], PLAIN[h.Q6], PLAIN[h.Q7], PLAIN[h.Q8_OPEN], "No questions, thank you."]
        on = self.run_call(h.ON, script)
        self.assertEqual(self.asked(on, h.Q9), [])
        rider = self.riders(on)
        self.assertEqual(len(rider), 1)
        self.assertIn("any questions about the role", rider[0])
        self.assertEqual(next(c for c in on["commits"] if c["key"] == "q8")["covered"], ["q9"])


class TestPartial(_Flow):
    def test_expected_hike_known_asks_only_negotiation(self):
        part = "And how open are you to negotiating that number if an offer comes through?"
        script = _script({h.Q6: "My current CTC is 4 LPA and I'm expecting a 30 percent hike.",
                          h.Q7: "Yes, it is negotiable."})
        on = self.run_call(h.ON, script, lines={5: "Got it, a 30 percent hike. Is there any flexibility on that?"})
        rider = self.riders(on)
        self.assertEqual(len(rider), 1)
        self.assertIn('their expected CTC: "30 percent hike"', rider[0])
        self.assertIn("how open are you to negotiating that number", rider[0])
        self.assertIn("early_partial_delivery_valve", self.early(on))
        del part
        drift = [dict(l[1]).get("error_category") for l in on["logs"]
                 if dict(l[1]).get("error_type") == "phone_delivery_gate"]
        self.assertNotIn("mandatory_ask_drift_reask", drift)
        q7 = next(c for c in on["commits"] if c["key"] == "q7")
        self.assertEqual(q7["disposition"], "asked_answered")
        # The known amount is never asked again (no S13 follow-up for it).
        self.assertNotIn("general_followup_asked", [dict(l[1]).get("error_category") for l in on["logs"]])

    def test_city_known_asks_only_the_area(self):
        script = _script({h.Q1: "I have worked in sales for three years. Currently I'm residing in Bangalore.",
                          h.Q9: "HSR Layout."})
        on = self.run_call(h.ON, script, lines={7: "Thanks, 30 days. Which part of the city do you live in?"})
        rider = self.riders(on)
        self.assertEqual(len(rider), 1)
        self.assertIn("which part of the city", rider[0])
        q9 = next(c for c in on["commits"] if c["key"] == "q9")
        self.assertEqual(q9["disposition"], "asked_answered")

    def test_a_line_that_skipped_the_part_is_still_reasked(self):
        # The valve opens only when the delivered line asked the remaining part.
        script = _script({h.Q6: "My current CTC is 4 LPA and I'm expecting a 30 percent hike.",
                          h.Q7: ["Yes, it is negotiable.", "Yes, it is negotiable."]})
        on = self.run_call(h.ON, script, lines={5: "Got it, a 30 percent hike. Shall we move on?"})
        drift = [dict(l[1]).get("error_category") for l in on["logs"]
                 if dict(l[1]).get("error_type") == "phone_delivery_gate"]
        self.assertIn("mandatory_ask_drift_reask", drift)
        notes = [i for t in on["trace"] for i in t["instructions"] if "never actually asked" in i]
        self.assertTrue(notes and "ask only the remaining part" in notes[0])


if __name__ == "__main__":
    unittest.main()
