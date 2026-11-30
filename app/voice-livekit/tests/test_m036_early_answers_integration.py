"""S23 early-answer mapping with S20, S21 and S22 on (integration 4b).

The real native coordinator on the S12 virtual clock, with the whole bundle on
(all 22 voice children, the shipped profile's shape). Synthetic generic phrases
only. What this pins, beyond S23's own suites:

* a skip commits through on_advance exactly once, under S22's seal, and spends
  nothing in S20's repair ledger (no counter, no spending admit, no record);
* a say-back dispute hold spends no repair budget either;
* a skipped key's commit next to a sealed split answer (the split carried with
  S22's provenance onto the next boundary) neither double-advances nor strands
  the cursor;
* the progress rows such a call produces are exactly the committed fixture
  ``fixtures/m036_s23_progress_rows.json``, which the API's evidence count reads
  (app/api/src/__tests__/phone-early-answer-credit.test.ts): one encoder (S22's
  ``cv1`` marker for carried words, 0086's own coverage row for a skip) and one
  reader (``carriedAnswerOwners`` / ``ANSWERED_DISPOSITIONS``);
* with S23 off (child or master) the same call's rows carry no skip.
"""
from __future__ import annotations

import ast
import asyncio
import json
import os
import unittest

import phone_answer_assembly as pa
import phone_early_answers as ea
import phone_repair_ledger as rl
from tests import m036_early_answer_harness as h
from tests.test_m036_early_answers_flow import SAYBACK_LINE, _Flow, _script
from tests.test_phone_gate import FakeEventClient, _FakeSpeech
from tools import m036_simulator_eval as sim_eval

PLAIN = h.PLAIN
FIXTURE = os.path.join(os.path.dirname(__file__), "fixtures", "m036_s23_progress_rows.json")
#: Location volunteered on the day-shift question (q4), so q9 is skipped at q8.
EARLY_Q4 = "Yes, I have worked day shifts. I'm comfortable, I'm staying in Koramangala."
#: A split final of the q8 answer after its commit read the text (pre-audio).
SPLIT = "and that is the standard period at my company."


class _SlowKeyClient(FakeEventClient):
    """The first request for ``key`` takes ``delay`` virtual seconds."""

    def __init__(self, key, delay):
        super().__init__()
        self.key, self.delay, self.requests = key, delay, []

    async def commit_boundary(self, session_id, question_key, expected_index, source_event_id, turns,
                              covered_question_keys=None, disposition=None):
        self.requests.append((question_key, expected_index, source_event_id,
                              tuple((t["speaker"], t["text"]) for t in turns),
                              tuple(covered_question_keys or ()), disposition))
        if question_key == self.key and sum(r[0] == self.key for r in self.requests) == 1:
            await asyncio.sleep(self.delay)
        return await super().commit_boundary(
            session_id, question_key, expected_index, source_event_id, turns,
            covered_question_keys=covered_question_keys, disposition=disposition,
        )


class _Integration(_Flow):
    def snapshot(self, agent, client, hooks):  # type: ignore[override]
        out = super().snapshot(agent, client, hooks)
        ledger = getattr(agent, "_m036_repair_ledger", None)
        seals = getattr(agent, "_m036_answer_seals", None)
        out["drift"] = dict(agent._ask_drift_reask_counts)
        out["continuations"] = dict(agent._continuation_counts)
        out["ledger_installed"] = ledger is not None
        out["ledger_records"] = [(v.family, v.question_key, v.exchange_id) for v in ledger.records] if ledger else []
        out["ledger_recovery"] = [(v.family, v.question_key) for v in ledger.recovery_records] if ledger else []
        out["seal_counters"] = dict(seals.counters) if seals is not None else None
        out["sealed"] = ({key: (s.expected_index, s.source_event_id, s.covered)
                          for key, s in seals._sealed.items()} if seals is not None else None)
        out["rows"] = sim_eval.boundary_ledger({"api": {"boundaries": [dict(b) for b in client.boundaries]}})
        out["requests"] = list(getattr(client, "requests", []))
        out["terminal"] = dict(agent._native_terminal_reason)
        out["ledger_log"] = [
            (c.kwargs.get("error_category"), c.kwargs.get("phase"))
            for c in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
            if c.kwargs.get("error_type") == rl.LOG_TYPE
        ]
        return out

    def split_call(self, profile, script, *, split_at, split=SPLIT, lines=None):
        """The harness call, except that the ``split_at`` exchange's commit is
        slow and a split final of it arrives after the commit read its text
        (before the reply's first audio): S22 carries it to the next boundary."""
        lines = dict(lines or {})

        async def scenario(clock):
            client = _SlowKeyClient(f"q{split_at + 1}", 2.0)
            agent, session, state, client, hooks = await self.coordinator(client=client)
            try:
                hooks["assistant_delivery_complete"].set()
                trace = []
                for index, text in enumerate(script):
                    context = await self.turn(hooks, text)
                    if index == split_at:
                        hooks["reply_handle"][0] = _FakeSpeech()
                        hooks["reply_started"].set()
                        hooks["speech_first_audio"].clear()
                        hooks["assistant_delivery_complete"].clear()
                        await asyncio.sleep(1.0)      # the commit read the answer; request in flight
                        split_context = await self.turn(hooks, split)
                        context.items.extend(split_context.items)
                        await asyncio.sleep(2.5)      # the slow request lands
                    else:
                        await asyncio.sleep(.05)
                    snapshot = agent._endpointing_reply_snapshot
                    trace.append({"candidate": text,
                                  "instructions": [str(i.get("content")) for i in context.items],
                                  "fallback": snapshot.get("fallback"),
                                  "keys": list(client.committed_keys)})
                    asked = lines.get(index) or snapshot.get("fallback") or ""
                    trace[-1]["delivered"] = asked
                    self.deliver(hooks, asked)
                await asyncio.sleep(.8)
                result = self.snapshot(agent, client, hooks)
                calls = hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                result.update(trace=trace, logs=[
                    [str(c.args[0]) if c.args else "", sorted((k, str(v)) for k, v in c.kwargs.items())]
                    for c in calls])
                return result
            finally:
                await self.close(hooks)
        return self.run_virtual(scenario, {**h.CONFIG, **profile})

    def assertCursorChain(self, rows):
        """Primary rows advance the cursor once each, by 1 + covered keys."""
        primary = [r for r in rows if ":coverage:" not in str(r["source_event_id"])]
        indexes = [r["question_index"] for r in rows]
        self.assertEqual(indexes, list(range(len(rows))), "one row per plan index, no gap, no repeat")
        keys = [r["question_key"] for r in primary]
        self.assertEqual(len(keys), len(set(keys)), "a key is committed once")


class TestSkipUnderTheWholeBundle(_Integration):
    def test_a_skip_commits_once_through_the_seal_and_spends_no_repair_budget(self):
        script = _script({h.Q4: EARLY_Q4, h.Q9: []})
        on = self.run_call(h.ON, script, lines={7: SAYBACK_LINE})
        self.assertTrue(on["ledger_installed"])
        self.assertIsNotNone(on["seal_counters"])
        self.assertIn("skip_full", self.early(on))
        q8 = [c for c in on["commits"] if c["key"] == "q8"]
        self.assertEqual(len(q8), 1)
        self.assertEqual((q8[0]["index"], q8[0]["covered"]), (7, ["q9"]))
        self.assertEqual(on["sealed"]["q8"], (7, "q:q8", ("q9",)))
        self.assertEqual(on["seal_counters"]["committed"], len(on["keys"]))
        self.assertEqual(on["seal_counters"]["reused"], 0)
        self.assertNotIn("q9", on["keys"])
        self.assertEqual(next(c for c in on["commits"] if c["key"] == "q10")["index"], 9)
        self.assertCursorChain(on["rows"])
        # S20: no counter, no spending admit, no record for anything.
        self.assertEqual((on["answer_reasks"], on["interrupt_reasks"], on["drift"], on["continuations"]),
                         ({}, {}, {}, {}))
        self.assertEqual(on["ledger_records"], [])
        self.assertEqual(on["ledger_recovery"], [])
        self.assertEqual(on["ledger_log"], [])

    def test_a_dispute_hold_spends_no_repair_budget(self):
        script = _script({h.Q4: EARLY_Q4, h.Q9: [],
                          h.Q10: ["No, that's not right, I moved last week.", "I live in Whitefield now.",
                                  PLAIN[h.Q10]]})
        on = self.run_call(h.ON, script, lines={7: SAYBACK_LINE})
        early = self.early(on)
        self.assertEqual(early.count("sayback_disputed"), 1)
        self.assertEqual(early.count("sayback_dispute_followup"), 1)
        self.assertEqual(len([c for c in on["commits"] if c["key"] == "q10"]), 1)
        self.assertEqual((on["answer_reasks"], on["interrupt_reasks"], on["drift"], on["continuations"]),
                         ({}, {}, {}, {}))
        self.assertEqual(on["ledger_records"], [])
        self.assertEqual(on["ledger_recovery"], [])
        self.assertCursorChain(on["rows"])


class TestSkipNextToASealedSplit(_Integration):
    """The skipping boundary (q8, covering q9) is itself split: its commit read
    the answer, then a further final arrived before the reply's first audio.
    S22 carries the split onto the next boundary that commits (q10, index 9)
    and names q8 (index 7) as its owner; the skip is untouched."""

    def _script(self):
        return [PLAIN[q] for q in h.PLAN[:3]] + [EARLY_Q4] + [PLAIN[q] for q in h.PLAN[4:8]] + [PLAIN[h.Q10]]

    def test_no_double_advance_no_stranded_cursor(self):
        on = self.split_call(h.ON, self._script(), split_at=7, lines={7: SAYBACK_LINE})
        self.assertIn("skip_full", self.early(on))
        self.assertNotEqual(on["terminal"].get("reason"), "persistence_failure")
        self.assertEqual(on["keys"], ["q1", "q2", "q3", "q4", "q5", "q6", "q7", "q8", "q10"])
        q8 = [r for r in on["requests"] if r[0] == "q8"]
        self.assertEqual(len(q8), 1, "q8 is requested once")
        self.assertEqual((q8[0][1], q8[0][2], q8[0][4]), (7, "q:q8", ("q9",)))
        q10 = [r for r in on["requests"] if r[0] == "q10"]
        self.assertEqual(len(q10), 1)
        self.assertEqual(q10[0][1], 9)
        self.assertEqual(q10[0][2], "q:q10:cv1:9:7")
        self.assertEqual(pa.parse_provenance(q10[0][2], "q10", 9), (7,))
        self.assertIn(("candidate", SPLIT), q10[0][3])
        self.assertEqual(q10[0][3][-1], ("candidate", PLAIN[h.Q10]))
        self.assertEqual(on["seal_counters"]["committed"], len(on["keys"]))
        self.assertCursorChain(on["rows"])
        self.assertEqual(self.asked(on, h.Q9), [])
        self.assertEqual(len(self.asked(on, h.Q10)), 1, "q10 is asked once (no re-ask, no repeat)")
        self.assertEqual(on["ledger_records"], [])
        self.assertEqual((on["answer_reasks"], on["interrupt_reasks"], on["drift"]), ({}, {}, {}))

    def test_the_rows_are_the_api_fixture(self):
        with open(FIXTURE, encoding="utf-8") as fh:
            fixture = json.load(fh)
        on = self.split_call(h.ON, self._script(), split_at=7, lines={7: SAYBACK_LINE})
        self.assertEqual(on["rows"], fixture["s23_on"]["rows"])
        # S23 off (the child, then the master): the same call asks q9.
        off_script = self._script()[:8] + [PLAIN[h.Q9], PLAIN[h.Q10]]
        child_off = self.split_call(h.CHILD_OFF, off_script, split_at=7)
        self.assertEqual(child_off["rows"], fixture["s23_child_off"]["rows"])
        self.assertNotIn("volunteered_with_evidence", [r["disposition"] for r in child_off["rows"]])
        master_off = self.split_call(h.MASTER_OFF, off_script, split_at=7)
        self.assertEqual(master_off["rows"], fixture["all_off"]["rows"])
        self.assertEqual(self.split_call(h.OFF, off_script, split_at=7)["rows"], fixture["all_off"]["rows"])


def _code_tokens(tree):
    """Every non-docstring string constant, name and attribute in ``tree``."""
    docstrings = set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and node.body:
            first = node.body[0]
            if isinstance(first, ast.Expr) and isinstance(first.value, ast.Constant):
                docstrings.add(id(first.value))
    tokens = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Constant) and isinstance(node.value, str) and id(node) not in docstrings:
            tokens.append(node.value)
        elif isinstance(node, ast.Name):
            tokens.append(node.id)
        elif isinstance(node, ast.Attribute):
            tokens.append(node.attr)
        elif isinstance(node, ast.arg):
            tokens.append(node.arg)
    return tokens


class TestOneEncoder(unittest.TestCase):
    """S22's phone_answer_assembly is the only writer and parser of carried-word
    provenance; S23's code (its module and its coordinator helpers) neither
    builds nor reads a source event id, a ``cv1`` marker or a coverage id."""

    FORBIDDEN = ("source_event_id", "cv1", ":coverage:", "provenance_source_event_id", "parse_provenance")

    def _assert_clean(self, tokens, where):
        for token in tokens:
            for forbidden in self.FORBIDDEN:
                self.assertNotIn(forbidden, token, f"{where}: {token!r}")

    def test_the_s23_module_has_no_encoder_or_parser(self):
        with open(ea.__file__, encoding="utf-8") as fh:
            self._assert_clean(_code_tokens(ast.parse(fh.read())), "phone_early_answers")

    def test_the_s23_coordinator_helpers_have_no_encoder_or_parser(self):
        import agent as agent_mod
        with open(agent_mod.__file__, encoding="utf-8") as fh:
            tree = ast.parse(fh.read())
        helpers = [node for node in ast.walk(tree)
                   if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name.startswith("_early_")]
        self.assertEqual(sorted(n.name for n in helpers), [
            "_early_compose_rider", "_early_defer", "_early_dispute_turn", "_early_drain", "_early_events",
            "_early_log", "_early_observe_now", "_early_partial_clause", "_early_partial_reask",
            "_early_turn_start"])
        for node in helpers:
            self._assert_clean(_code_tokens(node), node.name)


if __name__ == "__main__":
    unittest.main()
