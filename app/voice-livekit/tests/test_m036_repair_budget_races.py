"""S06 decision/counter race matrix on the S12 virtual clock. No providers.

Route and commit consume one immutable decision; counters move once per
logical exchange; a repeat targets the key the latest line actually asked,
even while the previous answer's commit is still in flight.
"""
from __future__ import annotations

import asyncio
import os
import unittest
from unittest.mock import patch

from tests.test_m036_repeat_presence import (
    ANSWER, CHILD_OFF, MASTER_OFF, OFF, ON, _S06Coordinator,
)
from tests.test_phone_gate import _FakeSpeech
import agent as agent_mod
import phone


class TestDecisionConsumption(_S06Coordinator):
    def test_route_and_commit_consume_identical_decision(self):
        _, on = self.run_case([ANSWER])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(len(on["consumed"]), 1)
        consumed = on["consumed"][0]
        self.assertIs(consumed, on["decision"])
        self.assertEqual((consumed.action, consumed.question_key), ("advance", "k1"))
        self.assertEqual(consumed.revision, 1)

    def test_off_profiles_record_no_decision(self):
        for profile in (OFF, MASTER_OFF, CHILD_OFF):
            with self.subTest(profile=profile):
                result = self.run_virtual(
                    lambda clock: self.schedule(clock, ["Hello", ANSWER]), profile)
                self.assertIsNone(result["decision"])
                self.assertEqual(result["consumed"], [])
                self.assertEqual(result["categories"], [])

    def test_held_repeat_decision_never_commits(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Hello")
                held = agent._clarification_decision[0]
                # Defense in depth: a boundary carrying a held repeat decision
                # (it can never be built by the hook) is skipped by the commit.
                boundary = {
                    "question": state.question_at(0), "prompt": state.question_at(0).spoken_text,
                    "candidate": "Hello", "expected_index": 0, "ask_delivered": True,
                    "source_event_id": phone.plan_source_event_id("k1"),
                    "exchange_id": held.exchange_id, "input_revision": held.revision,
                    "clarification_decision": held,
                    "answer_disposition": phone.PHONE_ANSWER_ANSWERED,
                }
                await agent._commit_after_reply(boundary)
                await asyncio.sleep(.2)
                return held, list(client.committed_keys), list(agent._clarification_consumed)
            finally:
                await self.close(hooks)
        held, keys, consumed = self.run_virtual(scenario, ON)
        self.assertEqual(held.action, "repeat_hold")
        self.assertEqual(keys, [])
        self.assertEqual(consumed, [held])

    def test_foreign_decision_is_logged_but_answer_kept(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, ANSWER)
                boundary = agent._advance_reply["exchange"]
                foreign = phone.phone_clarification_decision(
                    exchange_id=99, revision=7, question_key="k2")
                boundary["clarification_decision"] = foreign
                await asyncio.sleep(.8)
                categories = [
                    call.kwargs.get("error_category")
                    for call in hooks["log"].warn.call_args_list
                    if call.kwargs.get("error_type") == "phone_repeat_presence"
                ]
                return list(client.committed_keys), categories
            finally:
                await self.close(hooks)
        keys, categories = self.run_virtual(scenario, ON)
        self.assertEqual(keys, ["k1"], "a mismatched decision never drops the answer")
        self.assertIn("foreign_clarification_decision", categories)


class TestCounterRaces(_S06Coordinator):
    def test_counter_increment_racing_in_flight_commit(self):
        # k1's commit is still in flight when the candidate says "Hello" to
        # the next question; the repeat must target k2, never re-ask k1.
        off, on = self.run_case([ANSWER, "Hello"], slow_first_commit=True)
        q2 = on["questions"][1]
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["answer_reasks"], {"k2": 1})
        self.assertEqual(on["trace"][1]["objective"], q2)
        self.assertEqual(on["trace"][1]["fallback"], "Yes, I can hear you. " + q2)
        self.assertEqual(on["decision"].question_key, "k2")
        self.assertEqual([d.question_key for d in on["consumed"]], ["k1"])
        self.assertEqual(on["consumed"][0].action, "advance")

    def test_commit_outliving_the_wait_still_targets_next_key(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            original = client.commit_boundary

            async def slow(*args, **kwargs):
                key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                if key == "k1":
                    await asyncio.sleep(3.6)
                return await original(*args, **kwargs)
            client.commit_boundary = slow
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, ANSWER)
                await asyncio.sleep(.05)
                self.deliver(hooks, agent._endpointing_reply_snapshot.get("fallback"))
                await self.turn(hooks, "Repeat the question again")
                objective = agent._generation_objective
                counts = dict(agent._answer_reask_counts)
                await asyncio.sleep(4)
                categories = [
                    call.kwargs.get("error_category")
                    for call in hooks["log"].info.call_args_list
                    if call.kwargs.get("error_type") == "phone_repeat_presence"
                ]
                return objective, counts, list(client.committed_keys), categories, \
                    state.question_at(1).spoken_text
            finally:
                await self.close(hooks)
        objective, counts, keys, categories, q2 = self.run_virtual(scenario, ON)
        self.assertEqual(objective, q2)
        self.assertEqual(counts, {"k2": 1})
        self.assertEqual(keys, ["k1"])
        self.assertIn("repeat_owner_unsettled", categories)

    def test_requested_repeat_during_held_follow_up(self):
        # The answer gate holds a counter-question (re-ask 1); the repeat
        # request consumes the same budget (2); the next control is spent and
        # the inherited bounded advance runs exactly once.
        counter = "If I tell you my experience, will you hire me?"
        off, on = self.run_case([counter, "Hello", "Repeat the question again"])
        self.assertEqual([s["answer_reasks"] for s in on["trace"]],
                         [{"k1": 1}, {"k1": 2}, {"k1": 2}])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        self.assertEqual(on["categories"][0], "presence_hold")
        self.assertIn("repeat_exhausted", on["categories"])
        # Baseline: "Hello" already advanced past k1 as its "answer".
        self.assertEqual(off["trace"][1]["keys"], ["k1"])

    def test_control_fragment_during_held_reply_is_same_turn(self):
        # "Hello" is held; a second "hello hello" final lands before the held
        # reply's first audio: no second count, no commit, same objective.
        _, on = self.run_case(["Hello", ANSWER], fragment=(0, "hello hello"))
        q1 = on["questions"][0]
        self.assertEqual(on["trace"][0]["answer_reasks"], {"k1": 1})
        self.assertEqual(on["trace"][0]["keys"], [])
        self.assertEqual(on["trace"][0]["objective"], q1)
        self.assertIn("repeat_fragment_kept", on["categories"])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["answer_reasks"], {"k1": 1})

    def test_answer_fragment_during_held_reply_is_an_answer(self):
        _, on = self.run_case(["Hello"], fragment=(0, ANSWER))
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn(ANSWER, on["boundaries"][0][3][-1][1])
        self.assertEqual(on["answer_reasks"], {"k1": 1})

    def test_counters_do_not_reset_on_new_finals(self):
        # Two separate logical requests count twice; the spent budget is not
        # restored by later finals, and a third request cannot buy a hold.
        _, on = self.run_case(["Hello", "Repeat the question again", "Hello"])
        self.assertEqual([s["answer_reasks"] for s in on["trace"]],
                         [{"k1": 1}, {"k1": 2}, {"k1": 2}])
        self.assertEqual(on["categories"].count("repeat_exhausted"), 1)

    def test_split_final_answer_then_control_keeps_answer_evidence(self):
        # Continuation ownership outranks the repeat: a control final while
        # the answer's reply is pre-audio is part of that answer exchange.
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, ANSWER)
                hooks["reply_started"].set()
                hooks["speech_first_audio"].clear()
                hooks["assistant_delivery_complete"].clear()
                hooks["reply_handle"][0] = _FakeSpeech()
                await self.turn(hooks, "Hello")
                await asyncio.sleep(.8)
                return self.snapshot(agent, client, hooks)
            finally:
                await self.close(hooks)
        off = self.run_virtual(scenario, OFF)
        on = self.run_virtual(scenario, ON)
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn(ANSWER, on["boundaries"][0][3][-1][1])
        self.assertEqual(on["answer_reasks"], off["answer_reasks"])
        self.assertEqual(on["keys"], off["keys"])


class TestInterruptedOwnership(_S06Coordinator):
    @staticmethod
    async def _cut_line_scenario(self, clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["reply_started"].set()
                hooks["speech_first_audio"].set()
                hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
                hooks["assistant_delivery_complete"].clear()
                agent._prior_turn_interrupted_snapshot()["value"] = True
                await self.turn(hooks, "sorry I couldn't get you")
                await asyncio.sleep(.8)
                reasks = sum(
                    getattr(agent, name).get("k1", 0) for name in (
                        "_interrupted_reask_counts", "_answer_reask_counts",
                        "_continuation_counts",
                    )
                )
                return (list(client.committed_keys), dict(agent._interrupted_reask_counts),
                        agent._generation_objective, state.question_at(0).spoken_text, reasks)
            finally:
                await self.close(hooks)

    def test_cut_line_control_is_never_credited(self):
        # The bot's question was cut mid-line; "sorry I couldn't get you"
        # must not be credited as an answer (baseline credits it). S01 pinned
        # off so the inherited interrupted re-ask owns the cut line.
        scenario = lambda clock: self._cut_line_scenario(self, clock)  # noqa: E731
        with patch.dict(os.environ, {"PHONE_OBJECTIVE_PREEMPTIVE": "on",
                                     "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}):
            off = self.run_virtual(scenario, OFF)
            on = self.run_virtual(scenario, ON)
        self.assertEqual(off[0], ["k1"], "baseline defect: control credited")
        self.assertEqual(on[0], [])
        self.assertEqual(on[1], {"k1": 1})

    def test_cut_line_control_with_s01_on(self):
        # Integrated S01 + S06: whichever owns the cut line, the control is
        # not credited, k1 stays owed, and exactly one re-ask is counted.
        scenario = lambda clock: self._cut_line_scenario(self, clock)  # noqa: E731
        with patch.dict(os.environ, {"PHONE_OBJECTIVE_PREEMPTIVE": "on",
                                     "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}):
            on = self.run_virtual(scenario, ON)
        keys, _, objective, q1, reasks = on
        self.assertEqual(keys, [])
        self.assertEqual(objective, q1)
        self.assertEqual(reasks, 1)


class TestProtectedAndWait(_S06Coordinator):
    def test_protected_control_logs_no_foreign_decision(self):
        # Review finding 3: a control while a name confirmation is owed keeps
        # baseline and must not stamp a key-less decision onto the boundary.
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                agent._owed_name_confirm["value"] = True
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Hello")
                await asyncio.sleep(.8)
                result = self.snapshot(agent, client, hooks)
                result["warns"] = [
                    call.kwargs.get("error_category")
                    for call in hooks["log"].warn.call_args_list
                    if call.kwargs.get("error_type") == "phone_repeat_presence"
                ]
                result["consumed"] = [
                    (d.action, d.question_key) for d in agent._clarification_consumed]
                return result
            finally:
                await self.close(hooks)
        off = self.run_virtual(scenario, OFF)
        on = self.run_virtual(scenario, ON)
        for key in ("keys", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["warns"], [])
        self.assertTrue(all(key is not None for _, key in on["consumed"]))

    def test_owner_commit_wait_is_short_and_measured(self):
        # Review finding 4: a slow previous commit adds at most about 1 s of
        # silence before the lead, and the wait is logged for the battery.
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            original = client.commit_boundary

            async def slow(*args, **kwargs):
                key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                if key == "k1":
                    await asyncio.sleep(2.5)
                return await original(*args, **kwargs)
            client.commit_boundary = slow
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, ANSWER)
                await asyncio.sleep(.05)
                self.deliver(hooks, agent._endpointing_reply_snapshot.get("fallback"))
                loop = asyncio.get_running_loop()
                started = loop.time()
                await self.turn(hooks, "Hello")
                elapsed = loop.time() - started
                objective = agent._generation_objective
                await asyncio.sleep(3)
                waits = [
                    call.kwargs.get("duration_sec")
                    for call in hooks["log"].info.call_args_list
                    if call.kwargs.get("error_type") == "phone_repeat_presence"
                    and call.kwargs.get("error_category") == "repeat_owner_wait"
                ]
                return elapsed, waits, objective, state.question_at(1).spoken_text,                     list(client.committed_keys)
            finally:
                await self.close(hooks)
        elapsed, waits, objective, q2, keys = self.run_virtual(scenario, ON)
        self.assertEqual(len(waits), 1)
        self.assertLessEqual(waits[0], agent_mod.PHONE_REPEAT_PRESENCE_COMMIT_WAIT_SEC + .1)
        self.assertLess(elapsed, 1.5)
        self.assertEqual(objective, q2)
        self.assertEqual(keys, ["k1"])


# ── M036 S07: essential-repair races (same S12 virtual clock) ─────────────

from tests import test_m036_essential_repair as s07  # noqa: E402


class TestEssentialRepairRaces(s07._S07Coordinator):
    """Split finals, interrupted repairs, in-flight commits and the commit
    fence: one decision per exchange revision, one spend per logical turn."""

    def test_unrelated_split_final_during_held_repair_is_same_turn(self):
        off, on = self.case([s07.UNRELATED, "Thirty days."], fragment=(0, s07.GARBLE))
        held = on["trace"][0]
        self.assertEqual(held["keys"], [])
        self.assertEqual(held["answer_reasks"], {"k1": 1}, "no second count")
        self.assertEqual(held["objective"], on["questions"][0])
        self.assertEqual(held["fallback"], s07.NOTICE_LINE)
        self.assertEqual(on["s07"], ["essential_hold", "essential_fragment_kept"])
        self.assertEqual(on["ledger"], (1, 1), "no second spend")
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"])
        self.assertIn("Thirty days.", on["boundaries"][0][3][-1][1])

    def test_answer_split_final_during_held_repair_is_never_miscredited(self):
        # A short answer during the repair's pre-audio takes the inherited
        # not-yet-delivered path (one interrupted re-ask of the SAME key);
        # S07 never spends twice and nothing is credited to the wrong key.
        off, on = self.case([s07.UNRELATED, "Thirty days."], fragment=(0, "Thirty days."))
        self.assertEqual(on["trace"][0]["keys"], [])
        self.assertEqual(on["trace"][0]["objective"], on["questions"][0])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"])
        self.assertIn("Thirty days.", on["boundaries"][0][3][-1][1])
        self.assertNotIn(s07.UNRELATED, on["boundaries"][0][3][-1][1])
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertLessEqual(on["interrupt_reasks"].get("k1", 0), 1)
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["ledger"], (1, 1))
        # A substantive answer fragment is credited directly.
        answer = "I am serving my notice and can join in thirty days."
        off, on = self.case([s07.UNRELATED], fragment=(0, answer))
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn(answer, on["boundaries"][0][3][-1][1])

    def test_interrupted_unheard_repair_is_spent_not_refunded(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, s07.UNRELATED)
                await asyncio.sleep(.05)
                # The repair line is cut before the candidate heard it.
                hooks["speech_sequence"][0] += 1
                hooks["reply_started"].set()
                hooks["speech_first_audio"].set()
                hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
                hooks["assistant_delivery_complete"].clear()
                agent._prior_turn_interrupted_snapshot()["value"] = True
                await self.turn(hooks, s07.GARBLE)
                await asyncio.sleep(.8)
                ledger = agent._spontaneous_probe_ledger
                return (s07._categories(hooks), (ledger.total, ledger.essential_total),
                        dict(agent._answer_reask_counts), list(client.committed_keys))
            finally:
                await self.close(hooks)
        for preemptive in ("off", "on"):
            with self.subTest(preemptive=preemptive), \
                    patch.dict(os.environ, {"PHONE_OBJECTIVE_PREEMPTIVE": preemptive}):
                categories, ledger, reasks, keys = self.run_virtual(scenario, s07.ON)
                self.assertEqual(categories.count("essential_hold"), 1, "one repair only")
                self.assertEqual(ledger, (1, 1), "an unheard repair is not refunded")
                self.assertLessEqual(reasks.get("k1", 0), 2)
                self.assertLessEqual(keys.count("k1"), 1)

    def test_previous_commit_in_flight_never_repairs_a_stale_key(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            original = client.commit_boundary

            async def slow(*args, **kwargs):
                key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                if key == "k1":
                    await asyncio.sleep(2.0)
                return await original(*args, **kwargs)
            client.commit_boundary = slow
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Thirty days.")
                await asyncio.sleep(.05)
                self.deliver(hooks, agent._endpointing_reply_snapshot.get("fallback"))
                await self.turn(hooks, s07.UNRELATED)
                counts = dict(agent._answer_reask_counts)
                await asyncio.sleep(3)
                return (s07._categories(hooks), counts, list(client.committed_keys))
            finally:
                await self.close(hooks)
        off = self.run_virtual(scenario, s07.OFF)
        on = self.run_virtual(scenario, s07.ON)
        self.assertNotIn("essential_hold", on[0])
        self.assertEqual(on[1], off[1])
        self.assertEqual(on[2], off[2])
        self.assertEqual(on[2].count("k1"), 1)

    def test_in_flight_commit_makes_the_repair_abstain(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            blocker = asyncio.get_running_loop().create_task(asyncio.sleep(.5))
            agent._commit_tasks.add(blocker)
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, s07.UNRELATED)
                counts = dict(agent._answer_reask_counts)
                await asyncio.sleep(1.5)
                ledger = agent._spontaneous_probe_ledger
                return (s07._categories(hooks), counts, list(client.committed_keys),
                        ledger.total)
            finally:
                await asyncio.gather(blocker, return_exceptions=True)
                await self.close(hooks)
        off = self.run_virtual(scenario, s07.OFF)
        on = self.run_virtual(scenario, s07.ON)
        self.assertEqual(on[0], ["essential_owner_unsettled"])
        self.assertEqual((on[1], on[2]), (off[1], off[2]))
        self.assertEqual(on[3], 0)

    def test_held_essential_decision_never_commits(self):
        async def scenario(clock):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, s07.UNRELATED)
                held = agent._clarification_decision[0]
                boundary = {
                    "question": state.question_at(0), "prompt": state.question_at(0).spoken_text,
                    "candidate": s07.UNRELATED, "expected_index": 0, "ask_delivered": True,
                    "source_event_id": phone.plan_source_event_id("k1"),
                    "exchange_id": held.exchange_id, "input_revision": held.revision,
                    "clarification_decision": held,
                    "answer_disposition": phone.PHONE_ANSWER_ANSWERED,
                }
                await agent._commit_after_reply(boundary)
                await asyncio.sleep(.2)
                return held, list(client.committed_keys), s07._categories(hooks)
            finally:
                await self.close(hooks)
        held, keys, categories = self.run_virtual(scenario, s07.ON)
        self.assertEqual(held.action, "essential_hold")
        self.assertEqual(keys, [])
        self.assertIn("essential_hold_commit_skipped", categories)

    def test_commit_consumes_the_routed_decision_not_the_counter(self):
        # The exhausted decision routed at the turn is the very object the
        # commit consumed; the hold of the earlier exchange is never consumed.
        _, on = self.case([s07.UNRELATED, s07.GARBLE])
        self.assertEqual([d.action for d in on["consumed"]], ["essential_exhausted"])
        self.assertIs(on["consumed"][0], on["decision"])
        self.assertEqual(on["consumed"][0].question_key, "k1")
        _, on = self.case([s07.UNRELATED, "Thirty days."])
        self.assertEqual([(d.action, d.question_key) for d in on["consumed"]], [("advance", "k1")])

    def test_counters_do_not_reset_on_later_finals(self):
        # Hold, answer, then an unrelated reply to the next essential ask:
        # the k1 spend stays, k2 gets its own single repair.
        _, on = self.case([s07.UNRELATED, "Thirty days.", s07.GARBLE, s07.UNRELATED])
        self.assertEqual(on["answer_reasks"], {"k1": 1, "k2": 1})
        self.assertEqual(on["ledger"], (2, 2))
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertEqual(on["outcomes"], ["asked_answered", "asked_unanswered"])


# ── M036 S13: general follow-up races (same S12 virtual clock) ────────────

from tests import test_m036_general_followups as s13  # noqa: E402


class TestGeneralFollowupBudgetRaces(s13._S13Coordinator):
    """One decision per exchange revision; the commit consumes it; spent or
    unheard follow-ups never reset on a later final."""

    def test_commit_consumes_the_routed_general_decision_not_the_counter(self):
        _, on = self.case(["Around 120 calls daily."], seed={"_answer_reask_counts": {"k1": 2}})
        self.assertEqual([d.action for d in on["consumed"]], ["general_exhausted"])
        self.assertIs(on["consumed"][0], on["decision"])
        self.assertEqual((on["consumed"][0].question_key, on["consumed"][0].missing_slot),
                         ("k1", "q3.talk_time"))
        _, on = self.case(["Around 120 calls daily.", "Three hours."])
        # The held follow-up's decision is never consumed; the reply commits
        # under its own advance decision.
        self.assertEqual([(d.action, d.question_key) for d in on["consumed"]], [("advance", "k1")])

    def test_empty_final_during_held_follow_up_starts_no_second_loop(self):
        _, on = self.case(["Around 120 calls daily."], fragment=(0, ""))
        self.assertEqual(on["s13"].count("general_hold"), 1)
        self.assertEqual(on["ledger"], (1, 0))
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertLessEqual(on["keys"].count("k1"), 1)

    def test_s07_and_s13_share_one_allowance_per_key_and_three_per_call(self):
        self.QUESTIONS = (("k1", s13.Q["q8"]), ("k2", s13.Q["q7"]), ("k3", s13.Q["q3"]),
                          ("k4", s13.Q["q10"]), ("k5", s13.NEXT_Q))
        turns = [s07.UNRELATED, "Thirty days.",            # S07 on k1
                 "Negotiable.", "Around nine lakhs.",      # S13 on k2
                 "Around 120 calls daily.", "Three hours.",  # S13 on k3
                 "I handled UPSC courses."]                # pool spent: no probe
        _, on = self.case(turns, s06_controls=True)
        self.assertEqual(on["ledger"], (3, 1))
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["s13"].count("general_hold"), 2)
        self.assertEqual(on["s13"][-1], "general_exhausted")
        self.assertEqual(on["keys"], ["k1", "k2", "k3", "k4"])


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
