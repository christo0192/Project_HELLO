"""M036 S24: the 2026-12-02 demo call's reply shapes, in order, through the
real native coordinator (S12 virtual clock, in-memory fakes, no providers).

Short generic phrases with the call's shapes, never the candidate's words.
With PHONE_MISSED_ANSWER_REPAIR ON:

* q3's off-topic correction gets q3 asked again once;
* q4's bare "sure" gets one ask naming both open parts and the real answer
  lands on q4's own row;
* q6's deflection with an unpunctuated question back returns to q6;
* q7's amount-only answer gets S13's one-part follow-up (unchanged);
* q10's garble gets q10 asked again once before the closing question;
* the closing clarification is acknowledged, never answered as a question;
* no question that was answered is asked twice; every row is answered.

Budget: with the shared per-call probe pool already spent, the mandatory
questions (q4, q6) still get their one repair while an optional one does not.
"""
from __future__ import annotations

import asyncio
import unittest
from unittest.mock import patch

from tests import test_m036_general_followups as g
from tests.test_m036_demo_call_missed_answers import ON, PROD, s24_categories
from tests.test_phone_gate import _QnaEventClient, _default_state, _make_native_coordinator, _qna_window
import agent as agent_mod
import functools

#: The call's plan: keys, texts and mandatory flags (q8 as stored, cut short).
PLAN = (
    ("q1", g.Q["q1"], True), ("q2", g.Q["q2"], False), ("q3", g.Q["q3"], False),
    ("q4", g.Q["q4"], True), ("q5", g.Q["q5"], False), ("q6", g.Q["q6"], True),
    ("q7", g.Q["q7"], True), ("q8", "What is your notice period, and if things move ahead?", True),
    ("q9", g.Q["q9"], False), ("q10", g.Q["q10"], False),
)
#: (owed key while the reply is spoken, reply).
SCRIPT = (
    ("q1", "I lead inside sales at an online learning company."),
    ("q2", "I hit around 110 percent of target most months."),
    ("q3", "By the way, it is not Acme, it is Acmex."),
    ("q3", "About three hours of talk time and around eighty calls a day."),
    ("q4", "Sure."),
    ("q4", "I have done day shifts before and the office is fine for me."),
    ("q5", "Only one company so far, three years, and I grew there."),
    ("q6", "I will come to that, but first I want to check whether you have heard of Acmex."),
    ("q6", "My current fixed CTC is six lakhs."),
    ("q7", "I am looking at around fifteen lakhs."),
    ("q7", "Not open to negotiating."),
    ("q8", "I can bring it down to fifteen days."),
    ("q9", "Staying in Whitefield."),
    ("q10", "No. Regular score which is into normal gardening."),
    ("q10", "Software development courses, so tech courses, yes."),
)
INVITE = ("Got it. Before we wrap up, do you have any questions for me about the role, "
          "the team, or the process?")
LATE = "When I said development, I meant software development, so those count as tech courses."


class _WholeCall(g._S13Coordinator):
    QUESTIONS = tuple((key, text) for key, text, _ in PLAN)

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": mandatory, "hint": None}
            for key, text, mandatory in PLAN
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                  **self.COORDINATOR_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(
                turn_mode="toolless", state=state, qna_close_window=_qna_window({})[0],
                client=_QnaEventClient(), **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(state.cursor).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    async def call(self, clock, script, *, closing=None, ledger_seed=()):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            for action_id, key in ledger_seed:
                agent._spontaneous_probe_ledger.reserve(action_id, key, essential=False)
            hooks["assistant_delivery_complete"].set()
            trace = []
            for owed, text in script:
                context = await self.turn(hooks, text)
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "owed": owed, "text": text,
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "objective": agent._generation_objective,
                    "keys": list(client.committed_keys),
                    "fallback": snapshot.get("fallback"),
                })
                self.deliver(hooks, snapshot.get("fallback") or "")
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.8)
            closing_out = None
            if closing is not None:
                # The Q&A invite plays in full (S15: the invite must be heard).
                hooks["speech_sequence"][0] += 1
                hooks["latest_assistant"][0] = INVITE
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.05)
                context = await self.turn(hooks, closing)
                await asyncio.sleep(.05)
                closing_out = "\n".join(str(i.get("content")) for i in context.items)
            await asyncio.sleep(.8)
            return {
                "trace": trace, "keys": list(client.committed_keys),
                "outcomes": [row["disposition"] for row in client.boundaries],
                "rows": {row["question_key"]: row for row in client.boundaries},
                "s24": s24_categories(hooks), "s13": g._categories(hooks),
                "closing": closing_out,
                "closing_state": agent._closing_state_machine.state.value,
                "probe_total": agent._spontaneous_probe_ledger.total,
            }
        finally:
            await self.close(hooks)


class TestDemoCallReplayed(_WholeCall):
    def run_call(self, profile, script=SCRIPT, **kwargs):
        return self.run_virtual(lambda clock: self.call(clock, script, **kwargs), profile)

    def test_every_missed_answer_gets_one_repair_and_lands_on_its_own_row(self):
        out = self.run_call(ON, closing=LATE)
        keys = [key for key, _, _ in PLAN]
        self.assertEqual(out["keys"], keys, "every question committed once, in order")
        self.assertEqual(out["outcomes"], ["asked_answered"] * len(keys), out["outcomes"])
        self.assertEqual(
            sorted(c for c in out["s24"] if c.startswith(("missed_repair_", "question_back_"))),
            sorted(["missed_repair_correction", "missed_repair_bare_binary",
                    "question_back_deferral", "missed_repair_garble"]))
        self.assertIn("general_hold", out["s13"], "q7's one-part follow-up is unchanged")
        # The held turns: nothing committed, the SAME question in the instruction.
        by_text = {step["text"]: step for step in out["trace"]}
        for text, owed in (
            ("By the way, it is not Acme, it is Acmex.", "q3"), ("Sure.", "q4"),
            ("I will come to that, but first I want to check whether you have heard of Acmex.", "q6"),
            ("No. Regular score which is into normal gardening.", "q10"),
        ):
            step = by_text[text]
            self.assertNotIn(owed, step["keys"], owed + " held")
            self.assertIn(dict((k, t) for k, t, _ in PLAN)[owed], step["instructions"], owed)
        self.assertIn("Software development", " ".join(
            t["text"] for t in out["rows"]["q10"]["turns"] if t["speaker"] == "candidate"))
        self.assertIn("day shifts before", " ".join(
            t["text"] for t in out["rows"]["q4"]["turns"] if t["speaker"] == "candidate"))
        # The closing clarification is a statement, never answered as a question.
        self.assertIn("added to or corrected one of their earlier answers", out["closing"])
        self.assertNotIn("when you don't have a detail", out["closing"])
        self.assertEqual(out["closing_state"], "candidate_qna")
        # Pool: q3 + q10 (optional S24) and q7 (S13) = 3; q4 / q6 took none.
        self.assertEqual(out["probe_total"], 3)

    def test_off_profile_is_the_call(self):
        """S24 OFF: the call's misses come back (q3, q4, q6, q10 unanswered)."""
        script = tuple(row for row in SCRIPT if row[1] not in {
            "About three hours of talk time and around eighty calls a day.",
            "I have done day shifts before and the office is fine for me.",
            "My current fixed CTC is six lakhs.",
            "Software development courses, so tech courses, yes."})
        out = self.run_call(PROD, script=script)
        outcomes = dict(zip(out["keys"], out["outcomes"]))
        for key in ("q3", "q4", "q6", "q10"):
            self.assertEqual(outcomes[key], "asked_unanswered", key)
        self.assertEqual(out["s24"], [])

    def test_mandatory_questions_keep_their_repair_when_the_pool_is_spent(self):
        """The shared per-call pool already holds three probes: optional q3
        and q10 are refused (today's advance), mandatory q4 and q6 still get
        their one repair (the plan's `mandatory` flag, S24's budget rule)."""
        seed = (("seed:1:x1", "x1"), ("seed:2:x2", "x2"), ("seed:3:x3", "x3"))
        script = tuple(row for row in SCRIPT if row[1] not in {
            "About three hours of talk time and around eighty calls a day.",
            "Software development courses, so tech courses, yes.",
            "Not open to negotiating."})
        out = self.run_call(ON, script=script, ledger_seed=seed)
        cats = out["s24"]
        self.assertIn("missed_repair_bare_binary", cats)
        self.assertIn("question_back_deferral", cats)
        self.assertNotIn("missed_repair_correction", cats)
        self.assertNotIn("missed_repair_garble", cats)
        self.assertEqual(cats.count("missed_refused"), 2, cats)
        outcomes = dict(zip(out["keys"], out["outcomes"]))
        self.assertEqual(outcomes["q4"], "asked_answered")
        self.assertEqual(outcomes["q6"], "asked_answered")
        self.assertEqual(outcomes["q3"], "asked_unanswered")
        self.assertEqual(outcomes["q10"], "asked_unanswered")


if __name__ == "__main__":
    unittest.main()
