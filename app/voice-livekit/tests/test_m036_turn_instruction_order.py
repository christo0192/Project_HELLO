"""M036 lane A: the per-turn instruction keeps its place in a bounded context.

Evidence (simulator, 2026-11-29): `bounded_phone_chat_context` rebuilt a
context over its bound as [system/developer items] + [last N items]. The
newest per-turn instruction is the newest developer item, so it was emitted
right under the system prompt (index 1), about 20 messages above the latest
candidate line, and the model ignored it (the mandatory last question, the
questions invite, the word-for-word re-invite and the goodbye instruction).
Measured: 11% of OFF-baseline speaker requests, 31.7% in the ON smoke.

The SDK hands the turn hook a TEMPORARY copy of the chat context
(livekit agents `agent_activity`: "changes will not be kept inside the
Agent.chat_ctx"), so stale per-turn instructions never pile up: every
request carries only the instructions of its own turn. The only durable
developer item is the optional preloaded objective, which is replaced by id
each turn.

`PHONE_TURN_INSTRUCTION_ORDER` (child of PHONE_M036_BUNDLE, default off)
keeps the SAME retained items but in their original order: the bounded
layout is the short-call layout minus the old conversation items. Off (or
master off) is byte-identical to the baseline, which these tests pin too.
"""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch

import phone
import phone_m036_bundle

FLAG = "PHONE_TURN_INSTRUCTION_ORDER"
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
         "PHONE_FOLLOWUP_WORDING": "fixed"}
OFF = {**_BASE, "PHONE_M036_BUNDLE": "off"}
ON = {**_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
MASTER_OFF = {**_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "on"}
CHILD_OFF = {**_BASE, "PHONE_M036_BUNDLE": "on", FLAG: "off"}

PROMPT = "WHO YOU ARE - Christy: stable system prompt"
INSTRUCTION = (
    "React briefly to one concrete detail from the candidate's answer. Then "
    "ask naturally whether they have any questions about the role, team, "
    "company, or process. Do not say goodbye yet."
)


class Item:
    def __init__(self, role, text):
        self.role, self.text = role, text

    def __repr__(self):  # readable assertion diffs
        return f"{self.role}:{self.text[:24]}"


class Context:
    def __init__(self, items):
        self.items = items

    def copy(self):
        return Context(list(self.items))


def _call(n_pairs, *, instruction_before_user=True, extra_turn_items=()):
    """[prompt] + n_pairs (assistant, user) + this turn's instruction(s).

    The simulator's real-SDK snapshots put the turn instruction just before
    the latest candidate line (insert by created_at); both placements are
    covered.
    """
    items = [Item("system", PROMPT)]
    for i in range(n_pairs):
        items.append(Item("assistant", f"bot line {i}"))
        items.append(Item("user", f"candidate line {i}"))
    latest_user = items.pop()
    turn = [Item("developer", INSTRUCTION), *extra_turn_items]
    if instruction_before_user:
        items.extend([*turn, latest_user])
    else:
        items.extend([latest_user, *turn])
    return items, turn, latest_user


def _bounded(items, env):
    with patch.dict(os.environ, env):
        return phone.bounded_phone_chat_context(Context(items))


class TestReproduction(unittest.TestCase):
    """The defect, pinned on the baseline (flag off) exactly as measured."""

    def test_baseline_moves_the_newest_instruction_under_the_system_prompt(self):
        items, turn, latest_user = _call(20)  # 1 + 39 + 1 + 1 = 42 > 32
        self.assertGreater(len(items), phone.PHONE_CONTEXT_MAX_ITEMS)
        for env in (OFF, MASTER_OFF, CHILD_OFF):
            with self.subTest(env=env):
                out = _bounded(items, env).items
                self.assertEqual(out.index(turn[0]), 1)
                # It now sits ~20 items above the latest candidate line.
                self.assertEqual(out.index(latest_user) - out.index(turn[0]), 19)

    def test_why_the_instruction_is_treated_as_stable(self):
        # Every system/developer item is "authority"; the first 4 and the last
        # 4 are "stable" and emitted before the recent window. The current
        # turn instruction is the newest developer item, so it is always in
        # authority[-4:]; the id de-duplication then drops its real slot.
        items, turn, _ = _call(20)
        authority = [i for i in items if i.role in {"system", "developer"}]
        self.assertIn(turn[0], authority[-4:])


class TestOrderedBound(unittest.TestCase):
    def test_under_the_bound_the_context_is_returned_untouched(self):
        for n in (1, 5, 15):
            items, _, _ = _call(n)
            self.assertLessEqual(len(items), phone.PHONE_CONTEXT_MAX_ITEMS)
            ctx = Context(items)
            with patch.dict(os.environ, ON):
                self.assertIs(phone.bounded_phone_chat_context(ctx), ctx)

    def test_over_the_bound_the_instruction_keeps_its_place_after_the_conversation(self):
        for before in (True, False):
            with self.subTest(instruction_before_user=before):
                items, turn, latest_user = _call(20, instruction_before_user=before)
                out = _bounded(items, ON).items
                self.assertIs(out[0], items[0])
                # Same neighbours as in the full, untruncated layout.
                self.assertEqual(out[-2:], items[-2:])
                full_gap = items.index(latest_user) - items.index(turn[0])
                self.assertEqual(out.index(latest_user) - out.index(turn[0]), full_gap)

    def test_layout_equals_the_short_call_layout_minus_old_conversation(self):
        for n in (16, 20, 35, 60):
            items, _, _ = _call(n)
            off = _bounded(items, OFF).items
            on = _bounded(items, ON).items
            # Same retained items (same size, same membership) as the baseline.
            self.assertEqual(len(on), len(off))
            self.assertEqual({id(i) for i in on}, {id(i) for i in off})
            # ...in their original order: a subsequence of the full layout.
            self.assertEqual(on, [i for i in items if any(i is j for j in on)])
            dropped = [i for i in items if not any(i is j for j in on)]
            self.assertTrue(dropped)
            self.assertTrue(all(i.role in {"user", "assistant"} for i in dropped))

    def test_several_instructions_of_one_turn_keep_their_order(self):
        rider = Item("developer", "second instruction of the same turn")
        items, turn, latest_user = _call(25, extra_turn_items=(rider,))
        out = _bounded(items, ON).items
        self.assertLess(out.index(turn[0]), out.index(rider))
        self.assertLess(out.index(rider), out.index(latest_user))
        self.assertEqual(out[-3:], items[-3:])

    def test_an_older_durable_instruction_never_outranks_the_current_one(self):
        # A preloaded objective written into the durable context mid-call.
        items, turn, _ = _call(25)
        old = Item("developer", "older durable objective")
        items.insert(11, old)
        out = _bounded(items, ON).items
        self.assertIn(old, out)  # retained as today...
        self.assertLess(out.index(old), out.index(turn[0]))  # ...but older
        self.assertEqual(out.index(turn[0]), len(out) - 2)

    def test_the_stable_prefix_is_byte_stable_across_turns(self):
        items, _, _ = _call(40)
        prefixes = set()
        for cut in range(33, len(items) + 1):
            out = _bounded(items[:cut], ON).items
            prefixes.add(out[0].text)
            self.assertEqual(out[0].role, "system")
        self.assertEqual(prefixes, {PROMPT})

    def test_the_durable_context_is_never_mutated(self):
        items, _, _ = _call(30)
        before = list(items)
        ctx = Context(items)
        with patch.dict(os.environ, ON):
            bounded = phone.bounded_phone_chat_context(ctx)
        self.assertIsNot(bounded, ctx)
        self.assertEqual(ctx.items, before)

    def test_off_and_master_off_are_byte_identical_to_the_baseline(self):
        items, _, _ = _call(30)
        with patch.dict(os.environ, OFF):
            baseline = phone.bounded_phone_chat_context(Context(items)).items
        for env in (MASTER_OFF, CHILD_OFF):
            with self.subTest(env=env):
                self.assertEqual(_bounded(items, env).items, baseline)


#: The exact instruction wrapper `_speak_withdrawal_line` / `_end_midcall_opted_out`
#: use for the frozen Legal lines (spoken by the model "in these words").
SAY_VERBATIM = (
    "Say this to the candidate, in these words, and nothing else. Do NOT "
    "ask a screening question and do NOT add anything:\n"
)


class TestLegalLineInstructionInALongCall(unittest.TestCase):
    """Review finding 10: the opt-out and withdrawal lines are spoken from a
    per-turn "Say this ... in these words" instruction, so in a long call the
    baseline bound moved THAT instruction to the top too. ON keeps it newest,
    byte for byte; OFF keeps today's layout (pinned)."""

    LINES = {
        "opt_out": phone.PHONE_OPT_OUT_TEXT,
        "withdrawal_confirm": phone.PHONE_WITHDRAWAL_CONFIRM_TEXT,
        "withdrawal_reask": phone.PHONE_WITHDRAWAL_CONFIRM_REASK_TEXT,
        "revocation_busy": phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT,
    }

    def _long_call(self, line):
        items = [Item("system", PROMPT)]
        for i in range(22):  # 1 + 44 + 1 = 46 items, well over the bound
            items.append(Item("assistant", f"bot line {i}"))
            items.append(Item("user", f"candidate line {i}"))
        legal = Item("developer", SAY_VERBATIM + line)
        items.append(legal)
        self.assertGreaterEqual(len(items), 40)
        self.assertGreater(len(items), phone.PHONE_CONTEXT_MAX_ITEMS)
        return items, legal

    def test_on_the_legal_instruction_stays_newest_and_byte_identical(self):
        for name, line in self.LINES.items():
            with self.subTest(line=name):
                items, legal = self._long_call(line)
                out = _bounded(items, ON)
                self.assertIs(out.items[-1], legal)
                self.assertEqual(out.items[-1].text, SAY_VERBATIM + line)
                self.assertTrue(out.items[-1].text.endswith(line))
                self.assertIs(out.items[0], items[0])
                # Exactly one copy, never shortened or duplicated.
                self.assertEqual(sum(1 for i in out.items if line in i.text), 1)

    def test_off_keeps_todays_layout_with_the_line_intact(self):
        for name, line in self.LINES.items():
            for env in (OFF, MASTER_OFF, CHILD_OFF):
                with self.subTest(line=name, env=env):
                    items, legal = self._long_call(line)
                    out = _bounded(items, env).items
                    # Baseline (the defect, pinned): moved under the prompt...
                    self.assertEqual(out.index(legal), 1)
                    # ...but never altered or dropped.
                    self.assertEqual(legal.text, SAY_VERBATIM + line)
                    self.assertEqual(sum(1 for i in out if line in i.text), 1)


class TestFlagReader(unittest.TestCase):
    def test_reader_needs_the_master_and_the_literal_child(self):
        cases = [
            (ON, True), (OFF, False), (MASTER_OFF, False), (CHILD_OFF, False),
            ({**ON, FLAG: " ON "}, True), ({**ON, FLAG: "true"}, False),
            ({**ON, "PHONE_M036_BUNDLE": "true"}, False),
        ]
        for env, expected in cases:
            with self.subTest(env={k: env.get(k) for k in ("PHONE_M036_BUNDLE", FLAG)}):
                with patch.dict(os.environ, env):
                    self.assertIs(phone.phone_turn_instruction_order_enabled(), expected)


if __name__ == "__main__":
    unittest.main()
