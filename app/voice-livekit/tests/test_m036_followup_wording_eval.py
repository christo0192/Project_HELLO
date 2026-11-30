"""The S13 follow-up wording measurement tool (offline parts only)."""
from __future__ import annotations

import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from tests import test_phone_gate  # noqa: F401  (installs the SDK stubs agent.py needs)
import phone_question_slots as slots
from tools import m036_followup_wording_eval as tool


class TestBanks(unittest.TestCase):
    def test_every_partial_answer_selects_exactly_its_slot(self):
        self.assertEqual(set(tool.BANK), set(slots.FOLLOWUP_WORDING))
        for slot_key, answers in tool.BANK.items():
            self.assertGreaterEqual(len(answers), 10, slot_key)
            for answer in answers:
                with self.subTest(slot=slot_key, answer=answer):
                    self.assertEqual(tool.bank_selects(slot_key, answer), slot_key)

    def test_contexts_vary_persona_and_position(self):
        plans = [tool.context_plan("q7.stance", index) for index in range(10)]
        self.assertEqual({persona for _q, _a, persona in plans}, {"p1", "p2", "p3"})
        self.assertEqual({len(questions) for questions, _a, _p in plans}, {3, 4})
        for questions, answers, _persona in plans:
            self.assertEqual(questions[-1][0], "next")
            self.assertEqual(answers[-1][0], "q7")


class TestClassifier(unittest.TestCase):
    RECORD = {"slot": "q3.talk_time", "index": 0, "answer": "I used to handle around 120 calls daily.",
              "plan_question": tool.PLAN["q3"], "next_question": tool.PLAN["q4"]}

    def classify(self, line):
        with patch.dict(os.environ, {"PHONE_M036_BUNDLE": "on", "PHONE_WARM_FACTUAL_REPLIES": "on"}):
            return tool.classify(self.RECORD, line)

    def test_flags(self):
        clean = self.classify("That sounds like a full day on the phone. And how much talk time did you average?")
        self.assertEqual((clean["verdict"], clean["hard_veto"], clean["restated_figure"], clean["judgement"]),
                         ("delivered", None, False, False))
        # Warm follow-ups: a figure in the acknowledgement is replaced by the
        # guard, so the flags are read on a figure inside the question.
        figure = self.classify("Nice! So with 120 calls, how much talk time did you average?")
        self.assertTrue(figure["restated_figure"])
        self.assertTrue(figure["judgement"])
        restated = self.classify("120 calls, nice! How much talk time did you average?")
        self.assertTrue(restated["ack_changed"])
        self.assertFalse(restated["restated_figure"])
        # Warm follow-ups: graded praise is replaced by the S09 guard on a
        # model follow-up, so the spoken line carries neither flag.
        praised = self.classify("120 calls is impressive! How much talk time did you average?")
        self.assertTrue(praised["ack_changed"])
        self.assertEqual(praised["spoken"], "Thanks for explaining that. How much talk time did you average?")
        self.assertEqual(self.classify("Thanks for sharing that.")["hard_veto"], "question_mark_count")

    def test_classify_gates_the_s09_guard_as_production_does_in_any_environment(self):
        """MF4: the acknowledgement guard must be measured as the bundle runs
        it, even when the shell that runs the tool has S09 off."""
        record = {"slot": "q9.relocation", "index": 0, "answer": "I am in Chennai right now.",
                  "plan_question": tool.PLAN["q9"], "next_question": tool.PLAN["q10"]}
        line = "Okay, so you're near Anna Nagar in Chennai. Would you be open to relocating to Bangalore?"
        bare = {"PHONE_M036_BUNDLE": "off", "PHONE_WARM_FACTUAL_REPLIES": "off"}
        with patch.dict(os.environ, bare):
            row = tool.classify(record, line)
            self.assertEqual(os.environ["PHONE_WARM_FACTUAL_REPLIES"], "off", "the shell env is restored")
        self.assertTrue(row["ack_changed"], row["spoken"])
        self.assertNotIn("Anna Nagar", row["spoken"])
        self.assertTrue(row["spoken"].endswith("Would you be open to relocating to Bangalore?"))
        self.assertEqual(tool.production_env()["PHONE_FOLLOWUP_WORDING"], "model")

    def test_classify_reads_the_acknowledgement_as_a_follow_up(self):
        """Tune: production builds the guard with followup=True for a model
        follow-up generation, so the tool must too."""
        record = {"slot": "q5.durations", "index": 0, "answer": "I left for better growth and salary.",
                  "plan_question": tool.PLAN["q5"], "next_question": tool.PLAN["q6"]}
        line = ("Thanks for explaining that, you sound like a strong candidate. "
                "And roughly how long did you stay at each company?")
        row = tool.classify(record, line)
        self.assertTrue(row["ack_changed"], row["spoken"])
        self.assertEqual(row["spoken"],
                         "Thanks for explaining that, got it. And roughly how long did you stay at each company?")
        self.assertEqual(row["verdict"], "delivered")
        # Owner (warmth): a mild remark about the reason is spoken unchanged.
        mild = "Growth is a fair reason to move. And roughly how long did you stay at each company?"
        self.assertFalse(tool.classify(record, mild)["ack_changed"])

    def test_classify_hands_the_missing_part_to_the_guard(self):
        """Final review M1: production hands the held part's asked-check to
        the guard, so the tool must too: a judged question sentence without
        "?" or a cue word that names the part is kept."""
        record = {"slot": "q5.durations", "index": 0, "answer": "I left for better growth and salary.",
                  "plan_question": tool.PLAN["q5"], "next_question": tool.PLAN["q6"]}
        # The question sentence shares no two words with the plan question.
        line = "Okay. Since you'd fit right in, your time at each firm in years. Even a guess is fine."
        row = tool.classify(record, line)
        self.assertEqual(row["spoken"], line)

    def test_refresh_rebuilds_the_rider_from_an_earlier_follow_up_opening(self):
        """A request captured under an earlier follow-up rider is measured
        with the CURRENT instruction and rider, exactly as production would
        send it now."""
        import agent as agent_mod
        earlier = ("Open with a short, plain acknowledgement of what they talked about, never its number "
                   "and never a verdict, then")
        rider = (tool.RIDER_START + ": use contractions. Two or three short sentences. " + earlier
                 + " ask exactly ONE question.")
        record = {"slot": "q3.talk_time", "index": 0, "answer": "I used to handle around 120 calls daily.",
                  "plan_question": tool.PLAN["q3"],
                  "body": {"messages": [{"role": "user", "content": "x"},
                                        {"role": "system", "content": tool.MARKER + " old facts." + rider}]}}
        body = tool.refresh_instruction(record)
        content = body["messages"][-1]["content"]
        self.assertNotIn(earlier, content)
        self.assertIn(agent_mod._PHONE_FOLLOWUP_RIDER_SWAPS[0][1], content)
        resolved = slots.resolve_question_spec(tool.PLAN["q3"])
        missing, covered = slots.followup_facts(resolved, "q3.talk_time", [record["answer"]])
        self.assertTrue(content.startswith(agent_mod._phone_followup_instruction(missing, covered, "q3.talk_time")))
        self.assertEqual(content.count(tool.RIDER_START), 1)

    def test_report_reads_blind_labels_and_wilson(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp)
            rows = [dict(slot="q3.talk_time", index=0, sample=i, verdict="delivered" if i < 2 else "unconfirmed",
                         hard_veto=None, ack_changed=False, restated_figure=False, guessed_figure=False,
                         judgement=False, parroted_label=False, question="How much talk time?",
                         question_words=4, spoken="Okay. How much talk time?") for i in range(3)]
            (out / "cls-t.jsonl").write_text("\n".join(json.dumps(r) for r in rows), encoding="utf-8")
            (out / "labels-t.json").write_text(json.dumps(
                {"q3.talk_time|0|0": "ok", "q3.talk_time|0|1": "other_part", "q3.talk_time|0|2": "ok"}), encoding="utf-8")
            self.assertEqual(tool.report(out, "t", ["q3.talk_time"]), 0)
            table = json.loads((out / "report-t.json").read_text(encoding="utf-8"))["slots"]["q3.talk_time"]
            self.assertEqual(table["clean"], 2)
            self.assertEqual(table["runtime_vs_labels"], {"delivered_and_ok": 1, "false_accept": 1, "false_reject": 1})
        self.assertAlmostEqual(tool.wilson_low(30, 30), 0.886, places=3)


if __name__ == "__main__":
    unittest.main()
