"""M036 S27 code-first part reader (phone_part_rules): K1 rules, K2 bar, K3 tool."""

from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import phone_part_rules as rules  # noqa: E402
from phone_part_gates import Part  # noqa: E402
from tools import m036_part_rules_agreement as agreement  # noqa: E402
from tools import m036_part_rules_eval as offline  # noqa: E402

Q2 = "What sales targets were you given in your previous role, and what did you achieve?"
Q2_PARTS = (Part("what sales targets they were given", "figure"), Part("what they achieved", "figure"))
Q2_HINTS = [{"measure": "money", "cues": ["target"]}, {"measure": "money", "cues": ["achieved", "did"]}]
Q3 = "In your most recent role, what was your average talk time, and how many calls did you handle each day?"
Q3_PARTS = (Part("their average talk time", "figure"), Part("how many calls they handled each day", "figure"))
Q3_HINTS = [{"measure": "duration", "cues": ["talk time"]}, {"measure": "count", "noun": "calls", "cues": ["calls"]}]
Q4 = ("Do you have past experience working night shifts, and would you be comfortable working from the "
      "Koramangala, Bangalore office?")
Q4_PARTS = (Part("whether they have worked night shifts", "yes_no"),
            Part("whether they would be comfortable working from the office", "yes_no"))
Q4_HINTS = [{"cues": ["night", "shift"]}, {"cues": ["office", "location"]}]
Q10 = ("Have you sold tech courses in your current or past roles, and if so, which courses did you sell and "
       "what was the average ticket size for each?")
Q10_PARTS = (Part("whether they have sold tech courses", "yes_no"),
             Part("which courses they sold", "named", 1, "yes"),
             Part("the average ticket size", "figure", 1, "yes"))
Q10_HINTS = [{"cues": ["tech courses"]}, {"category": ["courses", "programs"]},
             {"measure": "money", "cues": ["ticket"]}]


def read(question, parts, hints, words) -> str:
    return " ".join(rules.read_parts(question, parts, hints, words))


class FigureRules(unittest.TestCase):
    def test_article_and_quantity_forms_are_figures(self):
        for words in ("My talk time was a couple of hours.", "Half an hour of talk time.",
                      "An hour of talk time.", "Teen ghante talk time."):
            self.assertEqual(read(Q3, Q3_PARTS, Q3_HINTS, words).split()[0], "G", words)

    def test_unit_or_cue_without_a_number_is_unsure_never_missing(self):
        self.assertEqual(read(Q3, Q3_PARTS, Q3_HINTS, "My talk time is 3 hours. Calls, I forget."), "G ?")
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "I crossed the target."), "? ?")

    def test_binding_both_directions(self):
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "20K dollars as a sales target."), "G M")
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "Target 10 lakh, did 12."), "G G")
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "My target was 20K and I achieved it."), "G ?")
        # Paid check P4: a percent on two money parts belongs to neither by a cue.
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "I hit 110 percent."), "? ?")

    def test_second_figure_without_its_own_cue_is_not_trusted(self):
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "Mera target 15 enrolments tha aur maine 18 kiye."), "G G")
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "10 lakh target and 12 lakh."), "G ?")

    def test_deflection_and_immediate_never_missing(self):
        q = "What is your expected CTC, and how open are you to negotiating?"
        parts = (Part("their expected ctc", "figure"), Part("how open they are to negotiating", "open"))
        hints = [{"measure": "money", "cues": ["expect"]}, None]
        self.assertEqual(read(q, parts, hints, "I am looking for a decent hike."), "? ?")
        q8 = "What is your notice period, and would you be able to join immediately or need some time?"
        p8 = (Part("their notice period", "figure"), Part("whether they can join", "open"))
        self.assertEqual(read(q8, p8, [{"measure": "period", "cues": ["notice"]}, None],
                              "I can join immediately."), "G ?")

    def test_vague_talk_without_any_figure_is_missing_review_v1(self):
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "Yeah, I was given good target and I was performing well."),
                         "M M")
        self.assertEqual(read(Q3, Q3_PARTS, Q3_HINTS, "Quite a lot of talk time, many calls every day."), "M ?")
        # No vague word: a cue alone still protects ("I crossed the target", an opener "Well").
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "I crossed the target every month."), "? ?")
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "Well, I crossed the target."), "? ?")
        self.assertEqual(read(Q2, Q2_PARTS, Q2_HINTS, "We were crossing it and fulfilling the target as well."), "? ?")
        # A figure anywhere, or a deflection, keeps the vague rule out.
        self.assertEqual(read(Q3, Q3_PARTS, Q3_HINTS, "Decent, around three hours of talk time."), "G M")
        q7 = "What is your expected CTC, and how open are you to negotiating?"
        p7 = (Part("their expected ctc", "figure"), Part("how open they are to negotiating", "open"))
        self.assertEqual(read(q7, p7, [{"measure": "money", "cues": ["expect"]}, None],
                              "A decent hike as per market standards."), "? ?")

    def test_no_hints_reads_from_the_label_or_never_missing(self):
        # P5: the labels name a duration and a count of calls.
        self.assertEqual(read(Q3, Q3_PARTS, [None, None], "Yes."), "M M")
        # A label that names no measure, with no hints: never M.
        vague = (Part("what they achieved", "figure"), Part("their outcome there", "figure"))
        self.assertEqual(read(Q2, vague, [None, None], "Yes."), "? ?")


class YesNoRules(unittest.TestCase):
    def test_second_part_missing_only_on_clear_absence(self):
        self.assertEqual(read(Q4, Q4_PARTS, Q4_HINTS, "Yes, I have worked night shifts before."), "G M")
        self.assertEqual(read(Q4, Q4_PARTS, Q4_HINTS, "Haan, night shift kiya hai."), "G M")
        for words in ("Yes, both are fine.", "Yes, and Koramangala works.", "Yes I have. Yes.",
                      "Yes, I did night shifts. Office is fine.", "Haan ji, dono chalega."):
            self.assertNotEqual(read(Q4, Q4_PARTS, Q4_HINTS, words).split()[1], "M", words)

    def test_a_question_word_of_the_other_part_blocks_missing(self):
        self.assertEqual(read(Q4, Q4_PARTS, Q4_HINTS, "Yes. Right now I work in Koramangala."), "G ?")

    def test_gate_contradiction_is_unsure(self):
        q9 = "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?"
        parts = (Part("whether they live in bangalore", "yes_no"), Part("which part of the city", "named", 1, "yes"),
                 Part("whether they are willing to relocate", "yes_no", 1, "no"))
        hints = [{"cues": ["living", "live"]}, {"category": ["area"]}, {"cues": ["relocate", "move"]}]
        self.assertEqual(read(q9, parts, hints, "No, I am in Chennai right now."), "G N M")
        self.assertEqual(read(q9, parts, hints, "Yeah yes. No, I'm living in HSR."), "G G N")  # V2: the area answers it


class NamedRules(unittest.TestCase):
    def test_abbreviations_digits_and_hinglish(self):
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "Yes, DSA and ML courses."), "G G M")
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "Yes, C++ and SQL programs."), "G G M")
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "Yes, Web3 courses."), "G G M")
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "Haan maine bahut courses beche hain."), "G M M")
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "Haan, data science ke courses beche."), "G G M")
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "No, only MBA programs."), "G N N")

    def test_a_given_gated_part_implies_its_gate_review_v2(self):
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, "I sold data science courses."), "G G M")
        q9 = "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?"
        parts = (Part("whether they live in bangalore", "yes_no"), Part("which part of the city", "named", 1, "yes"),
                 Part("whether they are willing to relocate", "yes_no", 1, "no"))
        hints = [{"cues": ["living", "live"]}, {"category": ["area"]}, {"cues": ["relocate", "move"]}]
        self.assertEqual(read(q9, parts, hints, "I'd be happy to relocate."), "G N G")

    def test_call_1733_q10(self):
        words = ("um, yes, I have sold uh um edtech and technical tech background programs like full stack and "
                 "uh um front end and back end engineering programs. Yeah.")
        self.assertEqual(read(Q10, Q10_PARTS, Q10_HINTS, words), "G G M")


class PaidCheckOne(unittest.TestCase):
    """Paid check round 1: the REAL deriver shapes (topic words as units, no
    hints on some parts) and the closed measures."""

    def test_model_units_are_ignored_and_the_label_gives_the_measure(self):
        real = [{"units": ["talk time"], "cues": ["average talk time"]}, {"units": ["calls"], "cues": ["each day"]}]
        parts = (Part("their average talk time in most recent role", "figure"),
                 Part("how many calls they handled each day to reach that average", "figure"))
        self.assertEqual(read(Q3, parts, real, "My average talk time is uh around 20 to 30 minutes."), "G M")
        self.assertEqual(read(Q3, parts, real, "I made around 150 calls a day."), "M G")

    def test_measures_bind_without_cues_and_cue_tokens_match(self):
        hints = [{"measure": "duration"}, {"measure": "count", "noun": "calls"}]
        self.assertEqual(read(Q3, Q3_PARTS, hints, "20 to 30 minutes."), "G M")
        tokens = [{"measure": "money", "cues": ["sales targets"]}, {"measure": "money", "cues": ["achieved"]}]
        self.assertEqual(read(Q2, Q2_PARTS, tokens, "My target was 10 lakh and I achieved 12 lakh."), "G G")
        self.assertEqual(read(Q2, Q2_PARTS, tokens, "Around 120 percent of target every quarter."), "? ?")

    def test_parts_without_hints_read_from_the_label(self):
        parts = (Part("whether they have past experience working night shifts", "yes_no"),
                 Part("whether they would be comfortable working from Koramangala Bangalore office", "yes_no"))
        hints = [{"cues": ["night shifts"]}, None]
        self.assertEqual(read(Q4, parts, hints, "Yes, I have worked night shifts before."), "G M")
        self.assertEqual(read(Q4, parts, hints, "Yes, and Koramangala is near my place."), "G G")
        self.assertEqual(read(Q4, parts, hints, "Yes, and the office location is fine."), "G G")


class OfflineBar(unittest.TestCase):
    def test_zero_wrong_missing_on_the_whole_row_set(self):
        doc = json.loads(offline.ROWS.read_text(encoding="utf-8"))
        result = offline.evaluate(doc)
        self.assertGreaterEqual(result["rows"], 29 + 40)
        self.assertEqual(result["total"]["wrong_m"], 0, result["wrong"])
        self.assertEqual(offline.main([]), 0)

    def test_the_bar_with_the_real_derived_parts(self):
        derive = Path("C:/tmp/m036/runs/code-first-derive.json")
        if not derive.is_file():
            self.skipTest("the paid derive file is not on this machine")
        doc, report = offline.with_derived(json.loads(offline.ROWS.read_text(encoding="utf-8")), derive)
        self.assertIn("q3", report["used"])
        result = offline.evaluate(doc)
        self.assertEqual(result["total"]["wrong_m"], 0, result["wrong"])


def _call(session_id: str, question: str, answer: str) -> dict:
    return {"session_id": session_id,
            "plan": {"question_count": 1, "questions": [{"key": "q3", "text": question, "mandatory": True}]},
            "turns": [{"i": 0, "speaker": "bot", "text": question, "gate": False},
                      {"i": 1, "speaker": "candidate", "text": answer, "gate": False}],
            "progress": []}


class AgreementTool(unittest.TestCase):
    def test_counts_only_and_lists_wrong_m_by_id(self):
        question = ("In your most recent role, how much talk time did you average and how many calls did you "
                    "handle per day?")
        with tempfile.TemporaryDirectory() as tmp:
            for name, answer in (("a", "About three hours, and 120 calls a day."), ("b", "Two hours.")):
                Path(tmp, f"{name}.json").write_text(json.dumps(_call(f"call-{name}", question, answer)),
                                                     encoding="utf-8")
            calls = agreement.load_calls(tmp)
            result = agreement.compare(calls, agreement.load_fixture())
            self.assertEqual(result["counts"]["turns"], 2)
            self.assertEqual(result["counts"]["gate_failures"], 0)
            self.assertEqual(result["wrong_m"], [])
            self.assertEqual(result["wrong_m_filtered"], [])
            self.assertEqual(result["counts"]["turns_reaching_s27"], 2)
            out = Path(tmp, "agg.json")
            self.assertEqual(agreement.main(["--source-dir", tmp, "--json-out", str(out)]), 0)
            self.assertNotIn("three hours", out.read_text(encoding="utf-8"))

    def test_the_non_answer_filter_mirrors_the_coordinator(self):
        q = "In your most recent role, how much talk time did you average and how many calls did you handle per day?"
        self.assertFalse(agreement.reaches_s27(q, "Sorry, I couldn't get you, can you repeat?"))
        self.assertFalse(agreement.reaches_s27(q, "I don't know."))
        self.assertTrue(agreement.reaches_s27(q, "About three hours, and 120 calls a day."))

    def test_every_fixture_spec_passes_the_gates(self):
        import phone_question_slots as slots
        texts = {
            "q2.results": "In your previous roles, how did your actual results compare to the targets you were expected to reach?",
            "q3.talk_calls": "In your most recent role, how much talk time did you average and how many calls did you handle per day?",
            "q4.shifts_office": "Have you worked day shifts before, and would you be comfortable working them from the HSR office?",
            "q5.tenure": "Looking back at your company history, how long did you stay in each, and what led you to move from one to the next?",
            "q7.expected_ctc": "What is your expected annual CTC for this role, and how open are you to negotiating that number if an offer comes through?",
            "q8.notice_dated": "What is your notice period, and if things move ahead, would you be able to start by 5 January?",
            "q8.notice_open": "What is your notice period, and how soon could you join if things move ahead?",
            "q9.location": "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?",
            "q10.products_tech": "In your previous role, which courses or products did you handle, and do you have experience selling tech courses?",
        }
        fixture = agreement.load_fixture()
        self.assertEqual(set(fixture), set(texts))
        for spec_id, text in texts.items():
            self.assertEqual(slots.resolve_question_spec(text)[0].spec_id, spec_id)
            self.assertIsNotNone(agreement.code_parts(text, fixture[spec_id]), spec_id)


class SimulatorParts(unittest.TestCase):
    """K9: a source plan row may carry parts; a source without them is unchanged."""

    def _source(self, parts=None):
        row = {"key": "q3", "text": "How much talk time and how many calls?", "mandatory": True}
        if parts is not None:
            row["parts"] = parts
        return {"session_id": "s1", "plan": {"question_count": 1, "questions": [row]},
                "turns": [{"i": 0, "speaker": "bot", "text": row["text"], "gate": False}], "progress": []}

    def test_parts_ride_along_and_absent_parts_change_nothing(self):
        from tools import m036_phone_simulator as sim
        parts = {"v": "qp3", "items": [{"label": "how much talk time", "kind": "figure"},
                                       {"label": "how many calls", "kind": "figure"}]}
        call = sim.parse_source(self._source(parts), "0" * 64)
        self.assertEqual(call.questions[0].parts, parts)
        self.assertEqual(call.scoring_context["question_plan"][0]["parts"], parts)
        plain = sim.parse_source(self._source(), "0" * 64)
        self.assertIsNone(plain.questions[0].parts)
        self.assertEqual(plain.scoring_context["question_plan"][0],
                         {"key": "q3", "text": "How much talk time and how many calls?", "mandatory": True})


class CodeFirstScenariosV4(unittest.TestCase):
    """Review V4: the checked-in scenario sources load, carry parts and hints,
    and the conflict scenario hands the worker a résumé that raises the probe."""

    def test_the_scenarios_load_as_a_source_dir(self):
        from tools import m036_code_first_scenarios_build as build
        from tools import m036_phone_simulator as sim
        import phone
        calls = sim.load_corpus(build.OUT)
        self.assertEqual(len(calls), 4)
        derive = Path("C:/tmp/m036/runs/code-first-derive-2.json")
        for call in calls:
            self.assertGreaterEqual(sum(1 for q in call.questions if q.parts), 8, call.source_id)
            self.assertTrue(all(item.get("hints") for q in call.questions if q.parts and q.key == "q10"
                                for item in q.parts["items"]))
            for q in call.questions:  # P2: no unit list ever reaches a scenario
                self.assertNotIn('"units"', json.dumps(q.parts or {}))
            q2 = next(q for q in call.questions if q.key == "q2")
            self.assertEqual([i["kind"] for i in q2.parts["items"]], ["figure", "figure"], "P7: as derived")
            # Rebuilding gives the checked-in bytes (built with --derived run 2).
            replies, context = build.SCENARIOS[call.source_id]
            on_disk = json.loads((build.OUT / f"{call.source_id}.json").read_text(encoding="utf-8"))
            if on_disk["parts_source"]["derived"] and not derive.is_file():
                continue
            plan = build.derived_plan(derive if on_disk["parts_source"]["derived"] else None)
            self.assertEqual(on_disk, build.build_source(call.source_id, replies, context, plan))
        conflict = next(c for c in calls if c.source_id == "s27-cf-2-dec08-1733-conflict")
        facts = phone.phone_resume_evidence(conflict.worker_context["candidate_evidence"])
        self.assertIsNotNone(phone.phone_deterministic_resume_conflict(build.Q10_1733, facts))
        self.assertTrue(all(c.worker_context is None for c in calls if c is not conflict))

    def test_a_dir_without_source_count_still_needs_115(self):
        from tools import m036_phone_simulator as sim
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp, "a.json").write_text(json.dumps(_call("a", "Q?", "A.")), encoding="utf-8")
            with self.assertRaises(sim.CorpusError):
                sim.load_corpus(tmp)


if __name__ == "__main__":
    unittest.main()
