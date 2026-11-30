"""S01 synthetic coordinator failure matrix. No providers, recordings or DB.

The inherited S12 clock runs the real coordinator and asserts task teardown.
OFF traces deliberately retain baseline defects; ON assertions are separate.
"""
from __future__ import annotations

import asyncio
from dataclasses import FrozenInstanceError
import inspect
import json
import os
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch

from tests.test_m036_timing_bank import _VirtualCoordinatorTest
from tests.test_phone_gate import _FakeSpeech
from tests import test_phone_overlap_merge as overlap_tests
import agent as agent_mod
import phone_m036_bundle
import phone

#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment.
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}
OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}
MASTER_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}
CHILD_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}
FIRST = "I have worked in operations for six years."
CONTINUATION = "I also handled monthly reconciliation reports for two years."
AUTHORED = "Thanks for sharing. What is your notice period?"


class TestCreditLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_interrupted_recovery"}


class TestFlagsAndPackaging(unittest.TestCase):
    def test_literal_flags_require_both_trimmed_on(self):
        for master in (None, "", "off", "false", "invalid", "ON", " on "):
            for child in (None, "", "off", "false", "invalid", "ON", " on "):
                with self.subTest(master=master, child=child), patch.dict(os.environ, {}, clear=True):
                    if master is not None:
                        os.environ["PHONE_M036_BUNDLE"] = master
                    if child is not None:
                        os.environ["PHONE_INTERRUPTED_CREDIT_GUARD"] = child
                    self.assertEqual(phone.phone_interrupted_credit_guard_enabled(),
                                     master in ("ON", " on ") and child in ("ON", " on "))

    def test_voice_only_dark_wiring(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        flag = "PHONE_INTERRUPTED_CREDIT_GUARD"
        schema = json.loads((root / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][flag],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(flag, schema["components"]["api"]["variables"])
        self.assertIn(flag + "=off", (worker / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(flag + ' = "off"', (worker / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(flag, (worker / "fly.toml").read_text(encoding="utf-8"))

    def test_related_answer_and_short_answer_controls(self):
        for question, answer, expected in (
            ("Are you comfortable with shifts?", "Yes", True),
            ("Do you use Excel?", "No", True),
            ("What is your notice period?", "Yes", False),
            ("Tell me about yourself.", "Yeah", False),
            ("Tell me about your recent role.", "I enjoy cooking Italian food every weekend.", False),
            ("Tell me about your recent role.", FIRST, True),
            ("What is your current and expected CTC?",
             "My current CTC is 20 LPA and expected is 30 LPA. Can you offer that?", True),
        ):
            with self.subTest(question=question, answer=answer):
                self.assertEqual(phone.phone_interrupted_answer_supported(question, answer), expected)

    def test_realistic_reached_answers_are_answers(self):
        # Negative controls for over-strict evidence: ordinary real answers
        # to a heard question must be credited (the baseline credits them).
        notice = "What is your notice period?"
        for question, answer in (
            (notice, "Immediately."),
            (notice, "It's one month."),
            (notice, "Two months but negotiable."),
            (notice, "I'm currently not employed so I can start right away."),
            (notice, "Ninety days, can be bought out."),
            (notice, "It is one month, I have already resigned."),
            (notice, "Thirty days, and it is negotiable."),
            ("Are you comfortable with night shifts?", "Yes, absolutely, no problem."),
            ("Are you comfortable with night shifts?", "Sure."),
            ("Do you have a laptop and a stable internet connection?", "Yes I do."),
            ("Would you be okay working from the office?", "Haan ji, that is fine."),
            ("What is your current and expected CTC?", "Currently 6 LPA, expecting around 8."),
            ("What sales targets have you handled?", "My quota was fifty lakh per quarter."),
            ("What sales targets have you handled?",
             "I was closing about 40 deals a month and hitting my numbers."),
            ("Which CRM tools have you used?", "Salesforce and Zoho mostly."),
            # A qualified yes/no to a yes/no question is an answer even when
            # the qualifier shares no word with the question.
            ("Are you okay with a field sales role?", "Yes but only within Bangalore."),
            ("Do you have a two-wheeler?", "Yes, I have a bike and a licence."),
            ("Can you relocate to Mumbai?", "No, my family is here in Chennai."),
            # An acceptance phrase answers a yes/no question; a place answers
            # a which-city question even with no shared word.
            ("Are you comfortable with night shifts?", "That works for me."),
            ("Are you comfortable with night shifts?", "It's fine with me."),
            ("Which city are you based in?", "I stay in Whitefield, Bangalore."),
            ("Where do you live currently?", "I live in Andheri."),
        ):
            with self.subTest(question=question, answer=answer):
                self.assertTrue(phone.phone_interrupted_answer_supported(question, answer))

    def test_clearly_wrong_pairings_stay_uncredited(self):
        notice = "What is your notice period?"
        for question, answer in (
            (notice, "Yes"),
            (notice, CONTINUATION),
            (notice, "I enjoy cooking Italian food for two hours."),
            (notice, "I enjoy cooking Italian food every weekend."),
            ("Tell me about yourself.", "Sure."),
            ("What sales targets have you handled?", FIRST),
            ("Which CRM tools have you used?", "Hello?"),
            ("Which CRM tools have you used?", "Sorry, okay."),
            ("Which CRM tools have you used?", ""),
            ("Which city are you based in?", "Yes."),
            ("Are you comfortable with night shifts?", "Yes, why do you ask?"),
            ("Tell me about yourself.", "That works for me."),
            ("Which city are you based in?", "I enjoy cooking Italian food every weekend."),
        ):
            with self.subTest(question=question, answer=answer):
                self.assertFalse(phone.phone_interrupted_answer_supported(question, answer))


class TestCoordinatorMatrix(_VirtualCoordinatorTest):
    async def schedule(self, clock, *, cut="bridge", committed=True, router=True,
                       target=True, cancelled=False, cap=False, answer=CONTINUATION,
                       callback_race=False, delivery_caps=False, second_question=None,
                       split=None, duplicate_cas=False, stale_revision=None,
                       continuation_during_reask=False, slow_origin=False,
                       then_answer=None, continued=0, delivered=False, settle=.01):
        with patch.dict(os.environ, {"PHONE_OBJECTIVE_PREEMPTIVE": "off" if router else "on"}):
            agent, session, state, client, hooks = await self.coordinator()
        if slow_origin:
            # The origin CAS outlives the 3 s overlap wait (slow API).
            original_commit = client.commit_boundary

            async def slow_commit(*args, **kwargs):
                key = kwargs.get("question_key", args[1] if len(args) > 1 else None)
                if key == "k1":
                    await asyncio.sleep(3.5)
                return await original_commit(*args, **kwargs)
            client.commit_boundary = slow_commit
        try:
            if second_question:
                state.questions[1] = phone.PhonePlanQuestion("k2", second_question, True, None)
            authored = "Thanks for sharing. " + state.question_at(1).spoken_text
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, FIRST)
            if committed:
                await asyncio.sleep(.01)
            origin = agent._advance_reply["exchange"]
            hooks["assistant_delivery_complete"].clear()
            hooks["reply_started"].set()
            hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
            hooks["speech_sequence"][0] = agent._advance_reply["seq"]
            if cancelled:
                hooks["speech_sequence"][0] += 1
            agent._prior_turn_interrupted_snapshot()["value"] = True
            if cut == "nothing":
                hooks["speech_first_audio"].clear()
                played = ""
            else:
                hooks["speech_first_audio"].set()
                played = "Thanks for sharing." if cut in {"bridge", "unknown"} else authored
            hooks["latest_assistant"][0] = phone.INTERRUPTED_QUESTION_PREFIX + played
            agent._spoken_source_parts = [] if cut == "unknown" else [authored]
            if not target:
                agent._advance_reply.update(seq=None, exchange=None)
            if cap:
                # Every unheard allowance spent: continuation (2) + interrupted (1).
                agent._continuation_counts["k2"] = 2
                agent._interrupted_reask_counts["k2"] = 1
            if continued:
                agent._continuation_counts["k2"] = continued
            if delivered:
                # The key was asked and heard earlier (the cut line is a later
                # re-ask); OFF has no such bit, so this only marks the ON state.
                getattr(agent, "_guard_delivered_keys", set()).add("k2")
            if delivery_caps:
                agent._ask_drift_reask_counts["k2"] = 2
                agent._answer_reask_counts["k2"] = 1
            if callback_race:
                asyncio.get_running_loop().call_soon(hooks["assistant_delivery_complete"].set)
            answer_ctx = await self.turn(hooks, answer)
            if continuation_during_reask:
                hooks["reply_started"].set()
                hooks["speech_first_audio"].clear()
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["assistant_delivery_complete"].clear()
                hooks["speech_sequence"][0] += 1
                await self.turn(hooks, "I also managed reconciliation for the operations team.")
            if then_answer:
                # The owed re-ask now plays in full and is delivered; only
                # then does the candidate answer it.
                await asyncio.sleep(settle)
                hooks["speech_sequence"][0] += 1
                hooks["reply_started"].set()
                hooks["speech_first_audio"].set()
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["latest_assistant"][0] = state.question_at(1).spoken_text
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, then_answer)
            if stale_revision:
                boundary = agent._advance_reply["exchange"]
                boundary[stale_revision] += 1
                boundary["candidate"] = "I enjoy cooking Italian food for two hours."
            if split:
                hooks["reply_started"].set()
                hooks["speech_first_audio"].clear()
                hooks["reply_handle"][0] = _FakeSpeech()
                await self.turn(hooks, split)
            if duplicate_cas:
                boundary = agent._advance_reply["exchange"]
                await asyncio.gather(agent._commit_after_reply(boundary),
                                     agent._commit_after_reply(boundary))
            await asyncio.sleep(4 if slow_origin else 1)
            decision = agent._interrupted_credit_decision[0]
            result = self.snapshot(agent, client, hooks)
            result.update(
                outcomes=[row["disposition"] for row in client.boundaries],
                decision=decision, origin_candidate=origin["candidate"],
                instructions="\n".join(str(item.get("content")) for item in answer_ctx.items),
                categories=[
                    call.kwargs.get("error_category")
                    for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                    if call.kwargs.get("error_type") in {
                        "phone_interrupted_recovery", "phone_turn_overlap",
                        "phone_toolless_commit",
                    }
                ],
                # unwrap: with M036 S02 on, the installed hook is its
                # functools.wraps turn tracker around the coordinator closure.
                compensation_slots=dict(inspect.getclosurevars(
                    inspect.unwrap(hooks["on_native_turn"])).nonlocals["compensation_slots"]),
                pending={key: agent._pending.get(key) for key in (
                    "ask_delivered", "answer_disposition", "answer_evidence",
                    "candidate", "exchange_id", "input_revision", "bounded_skip",
                )},
            )
            return result
        finally:
            await self.close(hooks)

    def run_case(self, **kwargs):
        async def scenario(clock):
            return await self.schedule(clock, **kwargs)
        # Every schedule proves master-OFF/child-ON and surgical-OFF match
        # the full baseline normalized ownership trace, including defects.
        baseline = self.run_virtual(scenario, OFF)
        for profile in (MASTER_OFF, CHILD_OFF):
            self.assertEqual(self.run_virtual(scenario, profile), baseline)
        return self.run_virtual(scenario, ON)

    def run_both(self, **kwargs):
        async def scenario(clock):
            return await self.schedule(clock, **kwargs)
        return self.run_virtual(scenario, OFF), self.run_virtual(scenario, ON)

    def assert_held(self, result, continuations=1):
        # An unheard ask is charged to the existing continuation allowance
        # (PHONE_CONTINUATION_ASK_CAP = 2) before the interrupted re-ask.
        self.assertEqual(result["keys"], ["k1"])
        self.assertEqual(result["interrupt_reasks"], {})
        self.assertEqual(result["continuations"], {"k2": continuations})
        self.assertIn("notice", result["objective"].lower())
        self.assertFalse(result["decision"].ask_delivered)
        self.assertEqual(result["decision"].action, "reask")

    def test_bridge_committed_router_on(self):
        self.assert_held(self.run_case())

    def test_bridge_router_off(self):
        self.assert_held(self.run_case(router=False))

    def test_nothing_played_uncommitted_merges_raw_words(self):
        result = self.run_case(cut="nothing", committed=False)
        self.assert_held(result)
        self.assertIn(CONTINUATION, result["origin_candidate"])
        self.assertIn(CONTINUATION, result["boundaries"][0][3][1][1])

    def test_unknown_is_not_heard_proof(self):
        self.assert_held(self.run_case(cut="unknown"))

    def test_no_target_still_requires_delivery(self):
        self.assert_held(self.run_case(target=False, router=False))

    def test_no_target_cap_exhaustion_skips_without_words(self):
        # No advance-reply origin: the retained (already durable) exchange is
        # the origin. The never-heard key's ANSWER still never carries the
        # words; they ride its row once as a carried turn (M036 integration).
        result = self.run_case(target=False, router=False, cap=True)
        self.assert_skipped_bounded(result)
        self.assert_skip_row_has_no_words(result, carried=True)

    def test_cancelled_handle_keeps_origin(self):
        result = self.run_case(cancelled=True, committed=False)
        self.assert_held(result)
        self.assertEqual(result["decision"].owner_key, "k1")
        self.assertIn(CONTINUATION, result["origin_candidate"])

    def test_delivery_callback_cannot_promote_cut(self):
        result = self.run_case(callback_race=True, committed=False)
        self.assert_held(result)
        with self.assertRaises(FrozenInstanceError):
            result["decision"].ask_delivered = True

    def test_reached_related_answer_commits_once(self):
        result = self.run_case(cut="question", answer="My notice period is thirty days.")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"], ["asked_answered", "asked_answered"])
        self.assertTrue(result["decision"].ask_delivered)
        self.assertEqual(result["interrupt_reasks"], {})

    def test_reached_unrelated_answer_holds(self):
        result = self.run_case(cut="question", answer="I enjoy cooking Italian food every weekend.")
        self.assertEqual(result["keys"], ["k1"])
        self.assertTrue(result["decision"].ask_delivered)
        self.assertFalse(result["decision"].answer_supported)

    def assert_skipped_bounded(self, result):
        # Cap exhaustion advances ONCE with the honest outcome: the unheard
        # key is skipped_bounded (never answered/delivered) and the call goes
        # on. No abort, no extra re-ask, no stuck hold.
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"][-1], "skipped_bounded")
        self.assertEqual(result["decision"].action, "advance_bounded")
        self.assertFalse(result["decision"].ask_delivered)
        self.assertFalse(result["decision"].answer_supported)
        self.assertFalse(result["pending"]["ask_delivered"])
        self.assertTrue(result["pending"]["bounded_skip"])
        self.assertIsNone(result["terminal"].get("reason"))

    def assert_skip_row_has_no_words(self, result, *, carried):
        # The continuation words belong to the origin exchange; the skipped
        # key's ANSWER never carries them (no wrong-key attachment). M036
        # integration fix (bundle reviews A/B/S11 blocker): when the origin
        # was already durable they are no longer lost from every boundary,
        # but ride the next boundary as ONE separate carried turn after its
        # bot line, never merged into its answer slot (the last turn).
        skipped = result["boundaries"][-1]
        self.assertEqual(skipped[0], "k2")
        self.assertEqual(skipped[3][0][0], "bot")
        self.assertEqual(skipped[3][-1], ("candidate", agent_mod.PHONE_UNHEARD_SKIP_CANDIDATE_TEXT))
        self.assertNotIn(CONTINUATION, skipped[3][-1][1])
        self.assertEqual(
            list(skipped[3][1:-1]), [("candidate", CONTINUATION)] if carried else [],
        )

    def test_exhausted_continuation_cap_advances_as_skipped_bounded(self):
        result = self.run_case(cap=True)
        self.assert_skipped_bounded(result)
        self.assertEqual(result["interrupt_reasks"], {"k2": 1})
        self.assertEqual(result["continuations"], {"k2": 2})
        self.assertEqual(result["decision"].owner_key, "k1")
        self.assert_skip_row_has_no_words(result, carried=True)

    def test_exhausted_cap_uncommitted_origin_keeps_words_with_origin(self):
        result = self.run_case(cap=True, committed=False)
        self.assert_skipped_bounded(result)
        self.assertIn(CONTINUATION, result["boundaries"][0][3][1][1])
        self.assert_skip_row_has_no_words(result, carried=False)

    def test_second_cut_on_unheard_mandatory_key_is_asked_again(self):
        # One continuation ask already spent: a second cut of the still
        # unheard (mandatory) notice question is asked again, never skipped.
        for cut in ("nothing", "bridge"):
            with self.subTest(cut=cut):
                result = self.run_case(cut=cut, continued=1, answer="One month.")
                self.assert_held(result, continuations=2)
                self.assertNotIn("skipped_bounded", result["outcomes"])

    def test_spent_continuation_allowance_falls_back_to_interrupted_reask(self):
        result = self.run_case(continued=2)
        self.assertEqual(result["keys"], ["k1"])
        self.assertEqual(result["continuations"], {"k2": 2})
        self.assertEqual(result["interrupt_reasks"], {"k2": 1})
        self.assertEqual(result["decision"].action, "reask")
        self.assertIn("notice", result["objective"].lower())

    def test_cut_reask_of_delivered_key_takes_inherited_path(self):
        # The key was already heard; the cut line (a cancelled re-ask, not
        # the advance reply) is not an unheard first ask. ON matches OFF and
        # the real notice answers are credited, never skipped_bounded.
        for answer in ("It is one month, I have already resigned.",
                       "Thirty days, and it is negotiable."):
            with self.subTest(answer=answer):
                off, on = self.run_both(cancelled=True, cap=True, delivered=True, answer=answer)
                self.assertIsNone(on["decision"])
                for field in ("keys", "outcomes", "boundaries", "objective",
                              "interrupt_reasks", "continuations", "answer_reasks"):
                    self.assertEqual(on[field], off[field], field)
                self.assertNotIn("skipped_bounded", on["outcomes"])
                self.assertNotIn(agent_mod.PHONE_UNHEARD_SKIP_CANDIDATE_TEXT, str(on["boundaries"]))

    def test_delivered_bit_needs_a_line_that_asked_the_key(self):
        # A fully played line marks the owed key heard only when that line
        # asked it; a patience / instruction line delivers no planned key.
        async def scenario(clock, patience):
            agent, session, state, client, hooks = await self.coordinator()
            try:
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, FIRST)
                await asyncio.sleep(.01)
                self.assertNotIn("k2", agent._guard_delivered_keys)
                snapshot = agent._endpointing_reply_snapshot
                self.assertEqual(snapshot.get("objective"), state.question_at(1).spoken_text)
                if patience:
                    snapshot.clear()
                    snapshot.update(fallback="Take your time.", objective=None, phase="patience")
                hooks["reply_handle"][0] = _FakeSpeech()
                hooks["speech_sequence"][0] = agent._advance_reply["seq"]
                hooks["assistant_delivery_complete"].set()
                await self.turn(hooks, "Umm")
                await asyncio.sleep(.01)
                return "k2" in agent._guard_delivered_keys
            finally:
                await self.close(hooks)
        self.assertTrue(self.run_virtual(lambda clock: scenario(clock, False), ON))
        self.assertFalse(self.run_virtual(lambda clock: scenario(clock, True), ON))

    def test_reached_real_answers_match_baseline_credit(self):
        # ON must not re-ask where OFF credits a real answer to a heard ask.
        for question, answer in (
            (None, "It's one month."),
            (None, "Immediately."),
            (None, "Two months but negotiable."),
            ("What sales targets have you handled?", "My quota was fifty lakh per quarter."),
            ("Do you have a laptop and a stable internet connection?", "Yes I do."),
        ):
            with self.subTest(answer=answer):
                off, on = self.run_both(cut="question", answer=answer, second_question=question)
                self.assertEqual(on["keys"], ["k1", "k2"])
                self.assertEqual(on["outcomes"][-1], "asked_answered")
                self.assertEqual(on["interrupt_reasks"], {})
                self.assertTrue(on["decision"].answer_supported)
                if off["keys"] == ["k1", "k2"]:
                    self.assertEqual(on["outcomes"], off["outcomes"])

    def test_reached_reask_uses_interrupted_wording(self):
        result = self.run_case(cut="question", answer="I enjoy cooking Italian food every weekend.")
        self.assertEqual(result["decision"].action, "reask")
        self.assertEqual(result["interrupt_reasks"], {"k2": 1})
        self.assertEqual(result["continuations"], {})
        self.assertIn(agent_mod.PHONE_INTERRUPTED_REASK_INSTRUCTION, result["instructions"])
        self.assertNotIn(agent_mod.PHONE_CONTINUATION_ASK_INSTRUCTION, result["instructions"])

    def test_combined_cap_does_not_add_interruption_allowance(self):
        result = self.run_case(delivery_caps=True)
        self.assert_skipped_bounded(result)
        self.assertEqual(result["interrupt_reasks"], {})

    def test_exhausted_no_target_records_volunteered_without_heard_bit(self):
        result = self.run_case(target=False, cap=True, answer="My notice period is thirty days.")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"][-1], "volunteered_with_evidence")
        self.assertFalse(result["pending"]["ask_delivered"])

    def test_exhausted_no_target_retains_origin_and_skips_honestly(self):
        result = self.run_case(target=False, cap=True)
        self.assert_skipped_bounded(result)
        self.assertEqual(result["decision"].owner_key, "k1")

    def test_exhausted_reached_unrelated_is_asked_unanswered(self):
        result = self.run_case(cut="question", cap=True,
                               answer="I enjoy cooking Italian food every weekend.")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"][-1], "asked_unanswered")

    def test_question_reached_before_origin_commit_uses_owed_question(self):
        result = self.run_case(cut="question", committed=False,
                               answer="My notice period is thirty days.")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["decision"].question_key, "k2")
        self.assertEqual(result["boundaries"][0][3][1][1], FIRST)
        self.assertEqual(result["boundaries"][1][3][1][1], "My notice period is thirty days.")

    def test_reached_unrelated_words_are_kept_with_the_reasked_key(self):
        # Bundle simulator corpus (15b52538, 197da234, 20d17499): the cut
        # question WAS reached, the candidate's words do not answer it, the
        # guard re-asks it. Those words used to reach no boundary at all; now
        # the re-asked key's boundary carries them once (never as its answer).
        then = "My notice period is thirty days."
        result = self.run_case(cut="question", answer=CONTINUATION, then_answer=then)
        self.assertEqual(result["keys"], ["k1", "k2"])
        k2 = result["boundaries"][1][3]
        self.assertEqual(k2[0][0], "bot")
        self.assertEqual(k2[-1], ("candidate", then))
        self.assertEqual(list(k2[1:-1]), [("candidate", CONTINUATION)])
        self.assertEqual(result["boundaries"][0][3][1][1], FIRST)

    def test_reached_work_duration_is_not_notice_evidence(self):
        result = self.run_case(cut="question", answer=CONTINUATION)
        self.assertEqual(result["keys"], ["k1"])
        self.assertFalse(result["decision"].answer_supported)

    def test_reached_reask_keeps_the_unsupported_words_as_carried_evidence(self):
        # Lane D (simulator 15b52538 / 197da234): the q1 continuation is said
        # over a q2 the router classes as reached, so it is evaluated as a q2
        # answer, is not one, and q2 is re-asked. The words were dropped from
        # every boundary. They now ride q2's boundary as one carried turn,
        # never as its answer (the reply to the re-ask stays the last turn).
        answer = "Thirty days."
        off, on = self.run_both(cut="question", answer=CONTINUATION, then_answer=answer)
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertEqual(on["decision"].action, "reask")
        self.assertEqual(on["boundaries"][0][3][1][1], FIRST)
        self.assertEqual(list(on["boundaries"][1][3][1:]),
                         [("candidate", CONTINUATION), ("candidate", answer)])
        self.assertEqual(on["outcomes"][-1], "asked_answered")
        # OFF, unchanged: the inherited router credits the continuation as
        # q2's answer (the misfile S01 exists to stop).
        self.assertEqual(off["boundaries"][1][3][-1], ("candidate", CONTINUATION))
        # The baseline profiles still equal OFF exactly.
        self.run_case(cut="question", answer=CONTINUATION, then_answer=answer)

    def test_reached_reask_never_carries_filler_or_the_origin_answer(self):
        for words in ("Hello?", FIRST):
            with self.subTest(words=words):
                result = self.run_case(cut="question", answer=words, then_answer="Thirty days.")
                self.assertEqual(result["keys"], ["k1", "k2"])
                self.assertEqual(len(result["boundaries"][1][3]), 2)

    def test_reached_cooking_duration_is_not_notice_evidence(self):
        result = self.run_case(cut="question", answer="I enjoy cooking Italian food for two hours.")
        self.assertEqual(result["keys"], ["k1"])
        self.assertFalse(result["decision"].answer_supported)

    def test_owner_script_pause_in_intro_then_answer_targets_after_hearing_it(self):
        # Owner acceptance scenario: pause during the introduction, resume
        # before the targets ask (bridge cut), then answer targets only after
        # hearing the re-ask. The continuation stays with the introduction.
        targets = "What sales targets have you handled?"
        answer = "My monthly sales target was ten lakh rupees and I met it every quarter."
        for committed in (False, True):
            for router in (True, False):
                with self.subTest(committed=committed, router=router):
                    result = self.run_case(committed=committed, router=router,
                                           second_question=targets, then_answer=answer)
                    self._assert_owner_script(result, committed, answer)

    def _assert_owner_script(self, result, committed, answer):
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["interrupt_reasks"], {})
        self.assertEqual(result["continuations"], {"k2": 1})
        self.assertEqual(result["decision"].owner_key, "k1")
        # The targets row's answer (its last turn) is the reply to the re-ask.
        self.assertEqual(result["boundaries"][1][3][-1], ("candidate", answer))
        self.assertNotIn(CONTINUATION, result["boundaries"][1][3][-1][1])
        if not committed:
            self.assertIn(CONTINUATION, result["boundaries"][0][3][1][1])
            self.assertEqual(len(result["boundaries"][1][3]), 2)
        else:
            # M036 integration fix: the introduction was already durable, so
            # the continuation rides the targets row once as a carried turn
            # (evidence kept), never inside its answer.
            self.assertEqual(
                list(result["boundaries"][1][3][1:-1]), [("candidate", CONTINUATION)],
            )
        self.assertEqual(result["outcomes"][-1], "asked_answered")
        self.assertIsNone(result["terminal"].get("reason"))

    def test_reached_intro_does_not_answer_targets(self):
        result = self.run_case(cut="question", answer=FIRST,
                               second_question="What sales targets have you handled?")
        self.assertEqual(result["keys"], ["k1"])
        self.assertFalse(result["decision"].answer_supported)

    def test_reached_yes_answers_only_a_polar_question(self):
        result = self.run_case(cut="question", answer="Yes",
                               second_question="Are you comfortable with shifts?")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"][-1], "asked_answered")

    def test_reached_short_duration_is_a_notice_answer(self):
        result = self.run_case(cut="question", answer="Thirty days")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"][-1], "asked_answered")

    def test_reached_decline_keeps_declined_disposition(self):
        result = self.run_case(cut="question", answer="I prefer not to answer that.")
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["outcomes"][-1], "asked_declined")

    def test_split_compensation_correction_revises_decision_and_preserves_words(self):
        first = "My current CTC is 20 LPA and expected is 30 LPA. Can you offer that?"
        correction = "Correction, my expected CTC is 35 LPA."
        result = self.run_case(cut="question", answer=first, split=correction,
                               second_question="What is your current and expected CTC?",
                               duplicate_cas=True)
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(result["decision"].candidate_revision, 2)
        self.assertIn(first, result["boundaries"][1][3][1][1])
        self.assertIn(correction, result["boundaries"][1][3][1][1])
        self.assertEqual(result["outcomes"][-1], "asked_answered")
        self.assertEqual(result["compensation_slots"], {"current": "20 LPA", "expected": "35 LPA"})

    def test_duplicate_cas_consumes_same_revision_once(self):
        result = self.run_case(cut="question", answer="My notice period is thirty days.",
                               duplicate_cas=True, callback_race=True)
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertEqual(len(result["boundaries"]), 2)

    def test_cut_commit_and_router_failure_matrix(self):
        for cut in ("nothing", "bridge", "unknown", "question"):
            for committed in (False, True):
                for router, target in ((True, True), (False, True), (False, False)):
                    with self.subTest(cut=cut, committed=committed, router=router, target=target):
                        answer = "My notice period is thirty days." if cut == "question" else CONTINUATION
                        result = self.run_case(cut=cut, committed=committed,
                                               router=router, target=target, answer=answer)
                        self.assertEqual(result["keys"], ["k1", "k2"] if cut == "question" else ["k1"])
                        self.assertEqual(result["decision"].ask_delivered, cut == "question")
                        if not committed and cut != "question":
                            self.assertIn(CONTINUATION, result["boundaries"][0][3][1][1])

    def test_stale_revision_cannot_use_old_supported_decision(self):
        # A boundary mutated after routing (text revision, input revision or
        # exchange) never commits the old supported credit, and never aborts
        # the call: it advances once with an honest asked_unanswered.
        for field in ("revision", "input_revision", "exchange_id"):
            with self.subTest(field=field):
                result = self.run_case(cut="question", answer="My notice period is thirty days.",
                                       stale_revision=field, duplicate_cas=True)
                self.assertEqual(result["keys"], ["k1", "k2"])
                self.assertEqual(len(result["boundaries"]), 2)
                self.assertEqual(result["outcomes"][-1], "asked_unanswered")
                self.assertIsNone(result["terminal"].get("reason"))

    def test_unsettled_origin_commit_asks_owed_key_without_credit_or_abort(self):
        # The origin CAS is still in flight past the bounded wait: no boundary
        # may be populated for the owed key yet. An unheard ask takes its one
        # re-ask; a reached ask is asked again without credit or counter.
        # Words stay with the origin, the call never aborts, origin lands once.
        for cut, answer, action, counts in (
            ("bridge", CONTINUATION, "reask", {}),
            ("question", "My notice period is thirty days.", "ask_unsettled", {}),
        ):
            with self.subTest(cut=cut):
                result = self.run_case(cut=cut, committed=False, slow_origin=True, answer=answer)
                self.assertEqual(result["keys"], ["k1"])
                self.assertEqual(result["decision"].action, action)
                self.assertEqual(result["decision"].question_key, "k2")
                self.assertEqual(result["interrupt_reasks"], counts)
                self.assertIn("notice", result["objective"].lower())
                self.assertIsNone(result["terminal"].get("reason"))
                if cut == "bridge":
                    self.assertIn(CONTINUATION, result["boundaries"][0][3][1][1])

    def test_fragment_during_unsettled_ask_is_the_same_logical_turn(self):
        # A second final while the uncounted ask_unsettled reply is still
        # pre-audio is kept as the same turn: no second guarded decision, no
        # counter, no second bounded wait or competing ask.
        result = self.run_case(cut="question", committed=False, slow_origin=True,
                               answer="My notice period is thirty days.",
                               continuation_during_reask=True)
        self.assertEqual(result["decision"].action, "ask_unsettled")
        self.assertEqual(result["decision"].revision, 1)
        self.assertEqual(result["interrupt_reasks"], {})
        self.assertEqual(result["continuations"], {})
        # The introduction and the reached answer; the fragment is not a turn.
        self.assertEqual(result["logical_turns"], 2)
        self.assertEqual(result["categories"].count("ask_unsettled"), 1)
        self.assertEqual(result["categories"].count("commit_wait_timeout"), 1)
        self.assertIsNone(result["terminal"].get("reason"))

    def test_reached_answer_during_unsettled_origin_is_held_not_reasked(self):
        # A heard answer arrives while the origin CAS is still in flight past
        # the bound. It is held for its key (not re-asked as new); the reply
        # to the check-back line joins it and k2 commits once with both.
        for fragment in (False, True):
            with self.subTest(fragment=fragment):
                result = self.run_case(
                    cut="question", committed=False, slow_origin=True,
                    answer="It's one month.", continuation_during_reask=fragment,
                    then_answer="Yes, that's right.", settle=3,
                )
                self.assertEqual(result["keys"], ["k1", "k2"])
                # (The slow-commit wrapper does not record dispositions.)
                self.assertEqual(result["pending"]["answer_disposition"], "answered")
                self.assertTrue(result["pending"]["ask_delivered"])
                k1_text = result["boundaries"][0][3][1][1]
                k2_text = result["boundaries"][1][3][1][1]
                self.assertEqual(k1_text, FIRST)
                self.assertIn("It's one month.", k2_text)
                self.assertIn("Yes, that's right.", k2_text)
                if fragment:
                    self.assertIn("reconciliation for the operations team", k2_text)
                self.assertEqual(result["interrupt_reasks"], {})
                self.assertEqual(result["categories"].count("ask_unsettled"), 1)
                self.assertEqual(result["categories"].count("held_answer_joined"), 1)
                self.assertIn(agent_mod.PHONE_UNSETTLED_ANSWER_CHECK_INSTRUCTION,
                              result["instructions"])
                self.assertNotIn(agent_mod.PHONE_CONTINUATION_ASK_INSTRUCTION,
                                 result["instructions"])
                self.assertIsNone(result["terminal"].get("reason"))

    def test_continuation_during_reask_before_audio_cannot_credit_unheard_next_key(self):
        # A further final while the guarded re-ask is still pre-audio is the
        # same logical turn: no second charge, no skip, no abort; the re-ask
        # still owns the reply and k2 stays owed.
        result = self.run_case(continuation_during_reask=True)
        self.assertEqual(result["keys"], ["k1"])
        self.assertFalse(result["decision"].ask_delivered)
        self.assertEqual(result["decision"].owner_key, "k1")
        self.assertEqual(result["decision"].action, "reask")
        self.assertEqual(result["interrupt_reasks"], {})
        self.assertEqual(result["continuations"], {"k2": 1})
        self.assertEqual(result["logical_turns"], 1)
        self.assertIsNone(result["terminal"].get("reason"))
        self.assertIn("notice", result["objective"].lower())


class TestInstructionOwnership(_VirtualCoordinatorTest):
    async def schedule(self, clock, kind, resolve=False, hesitate=False):
        with patch.object(phone, "judge_phone_coverage", new_callable=AsyncMock,
                          return_value=phone.PhoneCoverageVerdict(True, None, "model")):
            agent, session, state, client, hooks = await self.coordinator(coverage_judge_enabled=True)
            try:
                hooks["assistant_delivery_complete"].set()
                if kind == "identity":
                    state.resume_facts = {"name": "Avery"}
                    text = "My name is Jordan and I have worked in operations for six years."
                elif kind == "conflict":
                    state.resume_facts = {"current_role": {"title": "Data Engineer"}}
                    text = "I currently work as a sales manager and handle enterprise accounts."
                elif kind == "identity_reply":
                    agent._name_confirm_awaiting_reply.update(
                        key="synthetic-name", mismatch={"spoken_name": "Jordan", "record_name": "Avery"},
                        action_id=1,
                    )
                    text = "Yes"
                else:
                    agent._coverage_reanchor["question_key"] = "k1"
                    text = FIRST
                await self.turn(hooks, text)
                await asyncio.sleep(1)
                result = self.snapshot(agent, client, hooks)
                result["pending_key"] = getattr(agent._pending.get("question"), "key", None)
                result["conflict_key"] = agent._conflict_delivery.get("key")
                if resolve:
                    delivery = agent._name_confirm_delivery if kind == "identity" else agent._conflict_delivery
                    sequence = delivery["sequence"]
                    hooks["speech_sequence"][0] = sequence
                    value = agent._on_reply_delivered(False, sequence)
                    if asyncio.iscoroutine(value):
                        await value
                    hooks["assistant_delivery_complete"].set()
                    hooks["latest_assistant"][0] = (
                        phone.PHONE_NAME_CONFIRM_CLARIFICATION_TEXT if kind == "identity"
                        else phone.PHONE_RESUME_CONFLICT_CLARIFICATION_TEXT
                    )
                    reply = "Yes, Jordan is correct." if kind == "identity" else (
                        "I changed roles. My current role is sales manager and the resume is outdated."
                    )
                    if hesitate:
                        # A bare filler is not the reply to the name check:
                        # it is held by the patience gate, asks nothing and
                        # keeps the check awaiting its real reply.
                        ctx = await self.turn(hooks, "Umm")
                        await asyncio.sleep(.01)
                        self.assertEqual(ctx.items, [])
                        self.assertEqual(client.committed_keys, [])
                        self.assertIsNotNone(agent._name_confirm_awaiting_reply.get("key"))
                        reply = "Yes, it's me, I go by Jordan."
                    await self.turn(hooks, reply)
                    await asyncio.sleep(.01)
                    self.assertEqual(agent._interrupted_reask_counts, {})
                    if kind == "identity":
                        # The held introduction commits once with its own
                        # words; the name-check reply is attached to no key
                        # and the next key (notice) is asked, not k1 again.
                        self.assertEqual(client.committed_keys, ["k1"])
                        self.assertEqual(len(client.boundaries), 1)
                        self.assertEqual(client.boundaries[0]["turns"][1]["text"], text)
                        self.assertNotIn(reply, [
                            turn["text"] for row in client.boundaries for turn in row["turns"]
                        ])
                        self.assertIn("notice", agent._generation_objective.lower())
                    else:
                        # The conflict SOURCE answer commits its own key
                        # (inherited policy); the clarification reply never
                        # owns k2, which is still owed.
                        self.assertEqual(client.committed_keys, ["k1"])
                        self.assertEqual(client.boundaries[0]["turns"][1]["text"], text)
                    hooks["latest_assistant"][0] = state.question_at(1).spoken_text
                    await self.turn(hooks, "My notice period is thirty days.")
                    await asyncio.sleep(.01)
                    self.assertEqual(client.committed_keys, ["k1", "k2"])
                    self.assertEqual(client.boundaries[1]["turns"][1]["text"], "My notice period is thirty days.")
                return result
            finally:
                await self.close(hooks)

    def check(self, kind):
        async def scenario(clock):
            return await self.schedule(clock, kind)
        baseline = self.run_virtual(scenario, OFF)
        for profile in (MASTER_OFF, CHILD_OFF):
            self.assertEqual(self.run_virtual(scenario, profile), baseline)
        return self.run_virtual(scenario, ON)

    def test_identity_instruction_holds_source_answer_uncommitted(self):
        # The name check holds the cursor: the introduction is staged
        # (baseline staging) but never committed until the reply arrives.
        result = self.check("identity")
        self.assertEqual(result["keys"], [])
        self.assertEqual(result["pending_key"], "k1")
        self.assertEqual(result["phase"], "name_confirm")

    def test_conflict_source_answer_keeps_inherited_commit(self):
        # Identity/conflict policies stay unchanged: the source answer that
        # raised the probe still commits its own key, exactly as with OFF.
        async def scenario(clock):
            return await self.schedule(clock, "conflict")
        result = self.check("conflict")
        self.assertEqual(result, self.run_virtual(scenario, OFF))
        self.assertIsNotNone(result["conflict_key"])
        self.assertEqual(result["keys"], ["k1"])

    def test_identity_yes_never_consumes_planned_key(self):
        result = self.check("identity_reply")
        self.assertEqual(result["keys"], [])
        self.assertIsNone(result["pending_key"])
        self.assertIn("role", result["objective"].lower())

    def test_reanchor_keeps_source_answer_commit(self):
        result = self.check("reanchor")
        self.assertEqual(result["keys"], ["k1"])

    def test_cut_name_check_line_stays_with_identity_machinery(self):
        # A cut identity instruction line is not a planned ask: the credit
        # guard does not own the next turn, which matches the OFF baseline.
        async def scenario(clock):
            with patch.object(phone, "judge_phone_coverage", new_callable=AsyncMock,
                              return_value=phone.PhoneCoverageVerdict(True, None, "model")):
                agent, session, state, client, hooks = await self.coordinator(coverage_judge_enabled=True)
                try:
                    hooks["assistant_delivery_complete"].set()
                    state.resume_facts = {"name": "Avery"}
                    await self.turn(hooks, "My name is Jordan and I have worked in operations for six years.")
                    await asyncio.sleep(.01)
                    sequence = agent._name_confirm_delivery["sequence"]
                    self.assertIsNotNone(agent._name_confirm_delivery["key"])
                    hooks["speech_sequence"][0] = sequence
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].set()
                    hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
                    agent._prior_turn_interrupted_snapshot()["value"] = True
                    hooks["latest_assistant"][0] = phone.INTERRUPTED_QUESTION_PREFIX + "Thanks."
                    await self.turn(hooks, CONTINUATION)
                    await asyncio.sleep(1)
                    result = self.snapshot(agent, client, hooks)
                    result["decision"] = agent._interrupted_credit_decision[0]
                    return result
                finally:
                    await self.close(hooks)
        baseline = self.run_virtual(scenario, OFF)
        on = self.run_virtual(scenario, ON)
        self.assertIsNone(on["decision"])
        self.assertIsNone(baseline["decision"])
        self.assertEqual(on, baseline)

    def test_identity_resolution_returns_to_owed_plan_without_charging_confirmation(self):
        self.run_virtual(lambda clock: self.schedule(clock, "identity", resolve=True), ON)
        # Known baseline defect retained with OFF: the name-check reply
        # ("Yes, Jordan is correct.") is committed as the k1 answer.
        for profile in (OFF, MASTER_OFF):
            with self.subTest(profile=profile), self.assertRaises(AssertionError):
                self.run_virtual(lambda clock: self.schedule(clock, "identity", resolve=True), profile)

    def test_identity_hesitation_waits_for_the_real_reply(self):
        # "Umm" then "...yes, it's me, I go by Jordan": the filler is held,
        # the real reply then commits the held introduction once.
        self.run_virtual(
            lambda clock: self.schedule(clock, "identity", resolve=True, hesitate=True), ON,
        )

    def test_conflict_resolution_returns_to_owed_plan_without_charging_clarification(self):
        # Control: the inherited conflict machinery already fences the reply;
        # ON must keep it (the same flow passes with every profile).
        for profile in (ON, OFF, MASTER_OFF):
            with self.subTest(profile=profile):
                self.run_virtual(lambda clock: self.schedule(clock, "conflict", resolve=True), profile)


if __name__ == "__main__":
    unittest.main()
