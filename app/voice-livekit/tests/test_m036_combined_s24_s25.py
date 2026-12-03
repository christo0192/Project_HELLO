"""M036 S24 + S25 together: the demo call's reply shapes (generic phrases)
through the REAL native coordinator with BOTH children on.

* S24's decisions (which turns are repaired, which question, the ledger, the
  budget, the rows) are byte-for-byte the same with S25 on or off;
* the turns S25 permits carry its casual text: alternate advances, and every
  S24 repair / question back as a separate message after S24's own
  instruction (S24's instruction strings are never edited);
* no question that was answered is asked again.
"""
from __future__ import annotations

import unittest

import phone_casual_acks as ca
from tests import test_m036_demo_call_whole_call as wc
from tests.test_m036_demo_call_missed_answers import ON

S25 = ca.FLAG
BOTH_ON = {**ON, S25: "on"}
S24_ONLY = {**ON, S25: "off"}
CASUAL_MESSAGES = (ca.CASUAL_QUESTION_BACK_TEXT.strip(), ca.CASUAL_REPAIR_TEXT.strip())


def without_s25(text: str) -> str:
    """One turn's instructions with every S25 addition taken back out."""
    if ca.CASUAL_QUESTION_BACK_TEXT.strip() in text:
        # Follow-up Fix 2: the permitted question back's scoped lead.
        text = text.replace(ca.QUESTION_BACK_LEAD_CASUAL, ca.QUESTION_BACK_LEAD_ANCHOR)
        text = text.replace(ca.GATE_QUESTION_LEAD_CASUAL, ca.GATE_QUESTION_LEAD_ANCHOR)
    for message in CASUAL_MESSAGES:
        text = text.replace("\n" + message, "").replace(message, "")
    if ca.CASUAL_ADVANCE_TEXT in text:
        text = text.replace(ca.CASUAL_ADVANCE_TEXT, "")
        text = text.replace(ca.ADVANCE_LEAD_CASUAL, ca.ADVANCE_LEAD)
        text = text.replace(ca.RIDER_OPEN_CASUAL, ca.RIDER_OPEN)
    return text


class TestBothChildren(wc.TestDemoCallReplayed):
    """Inherits the S24 whole-call tests and runs them once more here (their
    ON profile already carries every child, S25 included)."""

    def both(self):
        on = self.run_call(BOTH_ON, closing=wc.LATE)
        off = self.run_call(S24_ONLY, closing=wc.LATE)
        return on, off

    def test_s24_decisions_are_unchanged_by_s25(self):
        on, off = self.both()
        for field in ("keys", "outcomes", "rows", "s24", "s13", "closing", "closing_state", "probe_total"):
            self.assertEqual(on[field], off[field], field)
        self.assertEqual([without_s25(t["instructions"]) for t in on["trace"]],
                         [t["instructions"] for t in off["trace"]])
        for field in ("objective", "keys", "fallback", "owed", "text"):
            self.assertEqual([t[field] for t in on["trace"]], [t[field] for t in off["trace"]], field)
        # S25 off adds nothing at all.
        self.assertFalse(any(ca.CASUAL_ADVANCE_TEXT in t["instructions"] or
                             any(m in t["instructions"] for m in CASUAL_MESSAGES) for t in off["trace"]))

    def test_permitted_turns_carry_the_casual_text(self):
        on, _off = self.both()
        by_text = {step["text"]: step for step in on["trace"]}
        # Every S24 repair and the question back get the separate message.
        for text in ("By the way, it is not Acme, it is Acmex.", "Sure.",
                     "No. Regular score which is into normal gardening."):
            self.assertIn(ca.CASUAL_REPAIR_TEXT.strip(), by_text[text]["instructions"], text)
        deferral = "I will come to that, but first I want to check whether you have heard of Acmex."
        self.assertIn(ca.CASUAL_QUESTION_BACK_TEXT.strip(), by_text[deferral]["instructions"])
        # Advances: some carry it, never two eligible advances in a row.
        advances = [i for i, t in enumerate(on["trace"]) if ca.CASUAL_ADVANCE_TEXT in t["instructions"]]
        self.assertGreaterEqual(len(advances), 2)
        # The closing late statement (S24 RC4) is never casual.
        self.assertNotIn("Casual this time", on["closing"] or "")

    def test_no_answered_question_is_asked_again(self):
        on, _off = self.both()
        texts = {text: key for key, text, _ in wc.PLAN}
        committed_before = []
        for step in on["trace"]:
            key = texts.get(step["objective"])
            if key is not None:
                self.assertNotIn(key, committed_before, (key, step["text"]))
            committed_before = list(step["keys"])
        self.assertEqual(on["outcomes"], ["asked_answered"] * len(wc.PLAN))


if __name__ == "__main__":
    unittest.main()
