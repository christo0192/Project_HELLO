"""The phone bot asks the saved order: plan order, never key order.

The agent editor lets a recruiter drag, insert and re-bucket screening
questions. Nothing stores a position: the role template's array order is
copied into the call's plan (``phone_normalize_question_plan``), so the worker
must ask strictly by plan index and treat every key as an opaque name. These
tests use a plan whose keys are deliberately OUT of numeric order (``q4``,
``q1``, ``custom-id``, ``q7``) and whose topics are not in the usual
compartment order, and drive the REAL native coordinator on the S12 virtual
clock with in-memory fakes (no providers, synthetic lines):

* the opening question is plan[0], whatever its key;
* each answer commits under the key at its plan position, with the expected
  index equal to that position, so progress lands on the right question;
* the next question asked after each commit is the next plan entry;
* a resumed leg (server cursor 2) continues at plan[2], not at any key
  derived from a number;
* the first-question prefetch is prepared for plan[cursor] and refused for
  any other entry.

Profiles: the M036 bundle OFF (baseline) and the deployed profile (bundle ON),
so neither path can depend on key text.
"""
from __future__ import annotations

import asyncio
import functools
import unittest
from unittest.mock import AsyncMock, patch

from tests import test_m036_general_followups as g
from tests.test_m036_demo_call_missed_answers import PROD
from tests.test_phone_gate import _QnaEventClient, _default_state, _make_native_coordinator, _qna_window
import agent as agent_mod
import phone

#: (key, text, mandatory) in the order the recruiter saved them. The keys are
#: not sorted, one is not a qN at all, and the topics are not in compartment
#: order (pay first, location last).
PLAN = (
    ("q4", g.Q["q6"], True),
    ("q1", g.Q["q1"], True),
    ("custom-id", g.CUSTOM_Q, False),
    ("q7", g.Q["q9"], False),
)
#: A complete answer for each key, so no repair or follow-up is owed.
ANSWERS = {
    "q4": "My current fixed CTC is six lakhs a year.",
    "q1": "I lead inside sales at an online learning company and handle a team of four.",
    "custom-id": ("I listened to their worries, shared results from similar students, "
                  "and followed up two days later."),
    "q7": "Yes, I live in Bangalore, in Whitefield.",
}
PROFILES = {"bundle_off": g.OFF, "deployed": PROD}


def _plan_state(cursor: int = 0, completed=None):
    return _default_state(
        questions=[
            {"key": key, "text": text, "mandatory": mandatory, "hint": None}
            for key, text, mandatory in PLAN
        ],
        cursor=cursor,
        completed=list(completed or []),
    )


class TestPlanParse(unittest.TestCase):
    def test_the_parsed_plan_keeps_array_order_with_unsorted_keys(self):
        state = _plan_state()
        self.assertTrue(state.ok)
        self.assertEqual([q.key for q in state.questions], [key for key, _, _ in PLAN])
        self.assertEqual(state.question_at(0).key, "q4")
        self.assertEqual(state.question_at(0).text, g.Q["q6"])
        self.assertEqual([q.mandatory for q in state.questions], [m for _, _, m in PLAN])

    def test_a_resumed_state_points_at_its_plan_position(self):
        state = _plan_state(cursor=2, completed=["q4", "q1"])
        self.assertEqual(state.cursor, 2)
        self.assertEqual(state.question_at(state.cursor).key, "custom-id")


class TestFirstQuestionPrefetch(unittest.IsolatedAsyncioTestCase):
    async def test_the_opening_prefetch_is_for_plan_0_whatever_its_key(self):
        state = _plan_state()
        with patch.object(phone, "phone_rephrase_first_question",
                          AsyncMock(side_effect=lambda text: text)) as rephrase:
            prefetch = phone.phone_start_q1_prefetch(state)
            self.assertIsNotNone(prefetch)
            self.assertEqual(prefetch.key, "q4")
            self.assertEqual(prefetch.planned_text, state.question_at(0).spoken_text)
            self.assertTrue(prefetch.matches(0, state.question_at(0)))
            # Not the numerically "first" key, and not any other position.
            q1 = next(q for q in state.questions if q.key == "q1")
            self.assertFalse(prefetch.matches(0, q1))
            taken = await phone.phone_take_q1_prefetch(prefetch, cursor=0, question=state.question_at(0))
            self.assertEqual(taken[0], state.question_at(0).spoken_text)
            rephrase.assert_awaited_once_with(state.question_at(0).spoken_text)

    async def test_a_resumed_leg_prefetches_the_question_at_its_cursor(self):
        state = _plan_state(cursor=2, completed=["q4", "q1"])
        with patch.object(phone, "phone_rephrase_first_question",
                          AsyncMock(side_effect=lambda text: text)):
            prefetch = phone.phone_start_q1_prefetch(state)
            self.assertEqual(prefetch.key, "custom-id")
            self.assertEqual(prefetch.cursor, 2)
            prefetch.cancel()


class _PlanOrderCall(g._S13Coordinator):
    async def coordinator(self, *, state=None, **kwargs):
        state = state or _plan_state()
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

    async def call(self, clock, owed_keys, *, state=None):
        agent, session, state, client, hooks = await self.coordinator(state=state)
        try:
            # What the coordinator has queued as the first question to ask
            # (its reply snapshot), before the candidate has said anything.
            opening = (agent._endpointing_reply_snapshot or {}).get("objective")
            hooks["assistant_delivery_complete"].set()
            asked_next = []
            for key in owed_keys:
                await self.turn(hooks, ANSWERS[key])
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                # The objective now queued: the question the bot asks next.
                asked_next.append(snapshot.get("objective"))
                self.deliver(hooks, snapshot.get("fallback") or "")
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.8)
            await asyncio.sleep(.8)
            return {
                "opening": opening,
                "asked_next": asked_next,
                "keys": list(client.committed_keys),
                "indexes": [row["expected_index"] for row in client.boundaries],
                "answers": {
                    row["question_key"]: " ".join(
                        t["text"] for t in row["turns"] if t["speaker"] == "candidate")
                    for row in client.boundaries
                },
                "bot_lines": {
                    row["question_key"]: " ".join(
                        t["text"] for t in row["turns"] if t["speaker"] == "bot")
                    for row in client.boundaries
                },
            }
        finally:
            await self.close(hooks)


class TestTheCallAsksPlanOrder(_PlanOrderCall):
    def _run(self, profile, owed_keys, **kwargs):
        return self.run_virtual(lambda clock: self.call(clock, owed_keys, **kwargs), profile)

    def test_a_whole_call_asks_and_commits_strictly_in_plan_order(self):
        keys = [key for key, _, _ in PLAN]
        spoken = [_plan_state().question_at(i).spoken_text for i in range(len(PLAN))]
        for name, profile in PROFILES.items():
            with self.subTest(profile=name):
                out = self._run(profile, keys)
                # The opening objective is plan[0] (the pay question), not "q1".
                self.assertEqual(out["opening"], spoken[0])
                # Committed under each key in plan order, at its plan index.
                self.assertEqual(out["keys"], keys)
                self.assertEqual(out["indexes"], [0, 1, 2, 3])
                # Each answer landed on the question it answered.
                for key in keys:
                    self.assertIn(ANSWERS[key], out["answers"][key], key)
                # After each commit the bot moves to the NEXT plan entry.
                for i in range(len(keys) - 1):
                    self.assertEqual(out["asked_next"][i], spoken[i + 1], f"after {keys[i]}")
                # The bot line recorded for each key is that key's own question.
                for i, key in enumerate(keys):
                    self.assertIn(spoken[i], out["bot_lines"][key], key)

    def test_a_resumed_leg_continues_at_its_plan_position(self):
        """Server cursor 2 (q4 and q1 done): the leg asks custom-id, then q7."""
        spoken = [_plan_state().question_at(i).spoken_text for i in range(len(PLAN))]
        for name, profile in PROFILES.items():
            with self.subTest(profile=name):
                out = self._run(profile, ["custom-id", "q7"],
                                state=_plan_state(cursor=2, completed=["q4", "q1"]))
                self.assertEqual(out["opening"], spoken[2])
                self.assertEqual(out["keys"], ["custom-id", "q7"])
                self.assertEqual(out["indexes"], [2, 3])
                self.assertEqual(out["asked_next"][0], spoken[3])


if __name__ == "__main__":
    unittest.main()
