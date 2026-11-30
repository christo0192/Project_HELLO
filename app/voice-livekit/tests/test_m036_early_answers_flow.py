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

    def test_the_invite_then_the_goodbye_play_in_order(self):
        # Review N9: the say-back rides the invite, then "no questions" ends
        # with the goodbye, in that order, and nothing is asked after it.
        script = [PLAIN[q] for q in h.PLAN[:3]] + [
            "Yes, I have worked day shifts. I'm staying in Koramangala.",
            PLAIN[h.Q5], PLAIN[h.Q6], PLAIN[h.Q7], PLAIN[h.Q8_OPEN], "No questions, thank you.",
            "Okay bye."]
        invite = ("Got it, thirty days, and you're staying in Koramangala. Do you have any questions "
                  "about the role, team, company, or process?")
        on = self.run_call(h.ON, script, lines={7: invite})
        delivered = [t.get("delivered") or "" for t in on["trace"]]
        self.assertEqual(delivered[7], invite)
        self.assertIn("Take care, bye.", delivered[8])
        self.assertEqual(delivered[9], "")
        self.assertIn("sayback_played", self.early(on))
        self.assertEqual(self.asked(on, h.Q9), [])


class TestReviewSchedules(_Flow):
    """The adversarial review's end-to-end schedules (MF1, MF3, MF4, MF8, MF10)."""

    def test_unsafe_early_mentions_are_asked_normally(self):
        for overrides, question in (
            ({h.Q4: "Yes I have done day shifts. I'm an immediate joiner. But I need 15 days to wrap up."},
             h.Q8_OPEN),
            ({h.Q4: "Yes, day shifts are fine. I'm living in Koramangala till this month end."}, h.Q9),
            ({h.Q4: "Yes, I have worked day shifts. I'm staying in Koramangala.",
              h.Q6: "My current CTC is 4 LPA. Actually I recently moved to Whitefield."}, h.Q9),
            ({h.Q4: "Yes, I have worked day shifts. I'm staying in Koramangala.",
              h.Q5: "Two years each, I moved for growth. Last month I shifted to Whitefield."}, h.Q9),
            ({h.Q4: "Yes, I have worked day shifts. I'm staying in Koramangala.",
              h.Q6: "Four LPA. Uh not Koramangala, I meant Kammanahalli."}, h.Q9),
        ):
            with self.subTest(overrides=list(overrides.values())):
                on = self.run_call(h.ON, _script(overrides))
                self.assertTrue(self.asked(on, question))
                self.assertNotIn("skip_full", self.early(on))
                self.assertEqual(self.riders(on), [])

    def test_mysore_road_is_never_quoted_as_a_city(self):
        on = self.run_call(h.ON, _script({h.Q4: "Yes, day shifts are fine. I live in Mysore road."}))
        self.assertTrue(self.asked(on, h.Q9))
        self.assertFalse(any("Mysore" in i for t in on["trace"] for i in t["instructions"]))

    def _dispute_call(self, dispute, *after):
        script = _script({h.Q4: "Yes, I have worked day shifts. I'm staying in Koramangala.",
                          h.Q9: [], h.Q10: [dispute, *after]})
        return self.run_call(h.ON, script, lines={7: SAYBACK_LINE})

    def test_a_bare_dispute_is_held_twice_then_the_owed_question_is_asked_again(self):
        on = self._dispute_call("No, that's not right, I moved last week.",
                                "I live in Whitefield now.", PLAIN[h.Q10])
        early = self.early(on)
        self.assertIn("sayback_played", early)
        self.assertEqual(early.count("sayback_disputed"), 1)
        self.assertEqual(early.count("sayback_dispute_followup"), 1)
        dispute, followup = on["trace"][8], on["trace"][9]
        self.assertTrue(any("is not right" in i and "Koramangala" in i for i in dispute["instructions"]))
        self.assertFalse(any(h.Q10 in i for i in dispute["instructions"] if "is not right" in i))
        self.assertTrue(any("correct detail you asked for" in i and h.Q10 in i
                            for i in followup["instructions"]))
        # Nothing was committed for the owed question until its real answer.
        self.assertNotIn("q10", dispute["keys"] + followup["keys"])
        q10 = [c for c in on["commits"] if c["key"] == "q10"]
        self.assertEqual(len(q10), 1)
        self.assertEqual(q10[0]["disposition"], "asked_answered")
        # The skip itself stays as filed (write-once rows; the transcript
        # keeps the correction) and no repair budget was spent.
        self.assertEqual(next(c for c in on["commits"] if c["key"] == "q8")["covered"], ["q9"])
        self.assertEqual((on["answer_reasks"], on["interrupt_reasks"]), ({}, {}))

    def test_a_dispute_with_the_new_value_is_held_once(self):
        on = self._dispute_call("Actually, not Koramangala, I live in Whitefield.", PLAIN[h.Q10])
        early = self.early(on)
        self.assertEqual(early.count("sayback_disputed"), 1)
        self.assertNotIn("sayback_dispute_followup", early)
        held = on["trace"][8]
        self.assertTrue(any("just corrected a detail you said back" in i and h.Q10 in i
                            for i in held["instructions"]))
        self.assertNotIn("q10", held["keys"])
        self.assertEqual(len([c for c in on["commits"] if c["key"] == "q10"]), 1)
        # Acknowledged once: no second "just corrected" rider on the next reply.
        self.assertFalse(any("has just corrected their" in i for t in on["trace"][9:]
                             for i in t["instructions"]))

    def test_a_plain_answer_after_the_sayback_is_never_held(self):
        on = self._dispute_call("No, I have not sold tech courses, I handled data science courses.")
        self.assertNotIn("sayback_disputed", self.early(on))
        self.assertIn("q10", [c["key"] for c in on["commits"]])


class TestPartialAskRepeats(_Flow):
    """Review int4c M2 (S23 N4): after the partial ask, a repeat request (S06)
    or an essential repair (S07) never re-asks the part the candidate already
    gave. The bot's OWN delivered partial ask is replayed; without one the
    model words an ask of only the remaining part. No code-authored question."""

    HIKE = "My current CTC is 4 LPA and I'm expecting a 30 percent hike."
    PARTIAL_Q7 = "Got it, a 30 percent hike. Is there any flexibility on that?"
    CLAUSE_Q7 = "Is there any flexibility on that?"
    CITY = "I have worked in sales for three years. Currently I'm residing in Bangalore."
    PARTIAL_Q9 = "Thanks, 30 days. Which part of the city do you live in?"
    CLAUSE_Q9 = "Which part of the city do you live in?"

    def _assert_replayed(self, on, row, clause, full):
        self.assertTrue(row["fallback"].endswith(clause), row["fallback"])
        self.assertNotIn(full, row["fallback"])
        self.assertTrue(any(clause in i for i in row["instructions"]), row["instructions"])
        self.assertFalse(any(full in i for i in row["instructions"]), row["instructions"])
        self.assertEqual(self.asked(on, full), [])

    def test_case_a_repeat_after_the_q7_partial_ask_replays_only_that_ask(self):
        script = _script({h.Q6: self.HIKE, h.Q7: ["Sorry, can you repeat that?", "Yes, it is negotiable."]})
        on = self.run_call(h.ON, script, lines={5: self.PARTIAL_Q7})
        self._assert_replayed(on, on["trace"][6], self.CLAUSE_Q7, h.Q7)
        self.assertIn("early_partial_repeat_replayed", self.early(on))
        q7 = next(c for c in on["commits"] if c["key"] == "q7")
        self.assertEqual(q7["disposition"], "asked_answered")

    def test_case_b_repeat_after_the_q9_partial_ask_replays_only_that_ask(self):
        script = _script({h.Q1: self.CITY, h.Q9: ["Sorry, I didn't get you.", "HSR Layout."]})
        on = self.run_call(h.ON, script, lines={7: self.PARTIAL_Q9})
        self._assert_replayed(on, on["trace"][8], self.CLAUSE_Q9, h.Q9)
        self.assertIn("early_partial_repeat_replayed", self.early(on))
        q9 = next(c for c in on["commits"] if c["key"] == "q9")
        self.assertEqual(q9["disposition"], "asked_answered")

    def test_without_a_delivered_partial_ask_the_model_asks_only_the_rest(self):
        script = _script({h.Q6: self.HIKE, h.Q7: ["Sorry, can you repeat that?", "Yes, it is negotiable."]})
        on = self.run_call(h.ON, script, lines={5: "Got it, a 30 percent hike."})
        row = on["trace"][6]
        verbatim = [i for i in row["instructions"] if "in these words" in i]
        self.assertFalse(any(h.Q7 in i for i in verbatim), verbatim)
        self.assertTrue(any(ea.PARTIAL_REPEAT_LEAD in i and 'their expected CTC: "30 percent hike"' in i
                            and "Do not ask for that again" in i for i in row["instructions"]),
                        row["instructions"])
        self.assertIn("early_partial_repeat_reworded", self.early(on))

    def test_an_essential_repair_after_the_q7_partial_ask_replays_only_that_ask(self):
        # S07 needs a delivered compensation ask: this partial ask names the CTC.
        clause = "How open are you to negotiating on that expected CTC?"
        script = _script({h.Q6: self.HIKE,
                          h.Q7: ["I really enjoy cooking Italian food with my family on weekends.",
                                 "Yes, it is negotiable."]})
        on = self.run_call(h.ON, script, lines={5: "Got it, a 30 percent hike. " + clause})
        self.assertIn("essential_hold", [dict(l[1]).get("error_category") for l in on["logs"]])
        self._assert_replayed(on, on["trace"][6], clause, h.Q7)
        self.assertIn("early_partial_repair_replayed", self.early(on))

    def test_child_off_keeps_the_inherited_full_question_repeat(self):
        script = [PLAIN[q] for q in h.PLAN[:5]] + [self.HIKE, "Sorry, can you repeat that?",
                                                   "I am expecting 6 LPA and I am open to negotiation."]
        off = self.run_call(h.CHILD_OFF, script)
        self.assertTrue(any(h.Q7 in i for i in off["trace"][6]["instructions"] if "in these words" in i))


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
        # Review int4c N5: "general_hold" is S13's real hold category (the
        # former "general_followup_asked" exists nowhere, so it was vacuous).
        self.assertNotIn("general_hold", [dict(l[1]).get("error_category") for l in on["logs"]])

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
