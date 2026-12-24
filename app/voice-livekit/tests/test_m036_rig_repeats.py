"""Rig lane F: repeated questions the live-like audio rig heard (2026-11-29).

Each schedule is rebuilt from a real rig call on the bundle (all children
on, commit d163b373) and drives the real native coordinator on the S12
virtual clock with in-memory fakes. No providers, recordings or database.

* pause_then_resume (S01): the SDK's user-turn ``started_speaking_at`` stayed
  about 1 s BEFORE each new bot line although the candidate began 3.5 s
  after it (local VAD). Every "30 days." was routed as overlapping speech and
  the notice question was asked 13 times.
* 897cb21a, over_talker, corrects_answer, slow_long_pauses (S06): after
  "Are you still there?" the candidate answered the owed question and the
  bot asked it again anyway.

OFF traces deliberately keep the baseline defects; every schedule also
proves master-OFF/child-ON and child-OFF equal the baseline trace.
"""
from __future__ import annotations

import asyncio
import functools
import types
import unittest
from unittest.mock import patch

from tests.test_m036_timing_bank import _VirtualCoordinatorTest
from tests.test_phone_gate import _FakeSpeech, _default_state, _make_native_coordinator
import agent as agent_mod
import phone
import phone_m036_bundle

#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
         "PHONE_FOLLOWUP_WORDING": "fixed"}
S01 = "PHONE_INTERRUPTED_CREDIT_GUARD"
S06 = "PHONE_REPEAT_PRESENCE_REPAIR"
S07 = "PHONE_ESSENTIAL_ANSWER_REPAIR"
ALL_ON = {**{name: "on" for name in phone_m036_bundle.CHILD_NAMES}, "PHONE_M036_BUNDLE": "on",
          "PHONE_FOLLOWUP_WORDING": "fixed", "PHONE_CANDIDATE_QNA_HOLD": "off"}  # M061 S28: the hold has its own tests; this suite pins today's behaviour
#: The k1 answer and the notice answer of the rig call, verbatim.
ROLE_ANSWER = "I managed operations and I was still describing my role."
NOTICE_ANSWER = "30 days."
POLAR = "Are you comfortable working night shifts?"


def _profile(master, **children):
    return {**_BASE, "PHONE_M036_BUNDLE": master, **children}


def _categories(hooks, error_type):
    calls = hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
    return [c.kwargs.get("error_category") for c in calls if c.kwargs.get("error_type") == error_type]


class _Rig(_VirtualCoordinatorTest):
    @staticmethod
    def deliver(hooks, text, anchor_ms):
        """The bot line ``text`` played in full; its first audio at ``anchor_ms``."""
        hooks["speech_sequence"][0] += 1
        hooks["reply_started"].set()
        hooks["speech_first_audio"].set()
        hooks["reply_handle"][0] = _FakeSpeech()
        hooks["latest_assistant"][0] = text
        hooks["latest_assistant_anchor"][0] = anchor_ms
        hooks["assistant_delivery_complete"].set()

    async def say_turn(self, hooks, text, started_ms=None):
        context = types.SimpleNamespace(items=[])
        metrics = {} if started_ms is None else {"started_speaking_at": started_ms / 1000.0}
        message = types.SimpleNamespace(text_content=text, metrics=metrics, created_at=None)
        try:
            await hooks["on_native_turn"](text, message, context)
        except Exception as exc:  # noqa: BLE001 - StopResponse ends a kept turn
            if "StopResponse" not in type(exc).__name__:
                raise
        return context

    @staticmethod
    def now_ms():
        return int(round(agent_mod.time.time() * 1000))

    def result(self, agent, client, hooks, contexts):
        out = self.snapshot(agent, client, hooks)
        out.update(
            instructions=["\n".join(str(i.get("content")) for i in c.items) for c in contexts],
            recovery=[c for c in _categories(hooks, "phone_interrupted_recovery")
                      if c in {"overlap_anchor_disproved", "delivered_key_inherited",
                               "overlap_answer_after_delivery"}],
            overlap=_categories(hooks, "phone_turn_overlap"),
            presence=[c for c in _categories(hooks, "phone_repeat_presence")
                      if c == "presence_reply_answered"],
        )
        out.pop("generation", None)
        return out


class TestStaleSdkAnchorPauseThenResume(_Rig):
    """pause_then_resume, new arm: 12 repeats of the notice question."""

    async def schedule(self, clock, *, vad=True, sdk_offset_ms=-980, onset_ms=3500,
                       finals=True, final_before_anchor_ms=None):
        speaking = {"value": False}
        agent, session, state, client, hooks = await self.coordinator(candidate_speaking=speaking)
        try:
            hooks["assistant_delivery_complete"].set()
            contexts = [await self.say_turn(hooks, ROLE_ANSWER)]
            await asyncio.sleep(.3)
            notice_line = agent._endpointing_reply_snapshot.get("fallback") or ""
            anchor = self.now_ms()
            self.deliver(hooks, notice_line, anchor)
            if final_before_anchor_ms is not None:
                # 897cb21a: a final of THIS turn arrived after the previous
                # hook but before the line's first audio (its words predate
                # the line; the SDK dispatched the turn late).
                agent_mod._m036_note_final_mark(speaking, (anchor - final_before_anchor_ms) / 1000.0)
            await asyncio.sleep(.8)
            if vad:
                # The rig's local VAD for the "30 days." turn (start 3.5 s
                # after the line's first audio, end 0.69 s later).
                event = types.SimpleNamespace(speech_duration=0.1, inference_duration=0.0)
                start_wall = (anchor + onset_ms) / 1000.0 + 0.1
                agent_mod._m036_note_vad_mark(speaking, "start_of_speech", event, start_wall)
                agent_mod._m036_note_vad_mark(speaking, "end_of_speech", event, start_wall + 0.69)
                if finals:
                    # Its STT final arrives 0.5 s after the speech end.
                    agent_mod._m036_note_final_mark(speaking, start_wall + 1.19)
            await asyncio.sleep(4.0)
            # The SDK's anchor sits ~1 s before the line (the stale commit time).
            contexts.append(await self.say_turn(hooks, NOTICE_ANSWER, anchor + sdk_offset_ms))
            await asyncio.sleep(1.0)
            return self.result(agent, client, hooks, contexts)
        finally:
            await self.close(hooks)

    async def straddle(self, clock, *, answer, delivered_offset=0):
        """over_talker (2026-11-29 rerun): "30 days." said across the notice
        line's first audio, then "30 days." again after the line played in
        full; the SDK merged both into one turn anchored before the line."""
        speaking = {"value": False}
        agent, session, state, client, hooks = await self.coordinator(candidate_speaking=speaking)
        try:
            hooks["assistant_delivery_complete"].set()
            contexts = [await self.say_turn(hooks, ROLE_ANSWER)]
            await asyncio.sleep(.3)
            notice_line = agent._endpointing_reply_snapshot.get("fallback") or ""
            anchor = self.now_ms()
            self.deliver(hooks, notice_line, anchor)
            event = types.SimpleNamespace(speech_duration=0.25, inference_duration=0.0)
            # VAD: onset 0.23 s before the line's first audio, end 0.81 s after.
            agent_mod._m036_note_vad_mark(speaking, "start_of_speech", event, (anchor + 20) / 1000.0)
            await asyncio.sleep(.81)
            agent_mod._m036_note_vad_mark(speaking, "end_of_speech", event, self.now_ms() / 1000.0)
            await asyncio.sleep(8.0)
            await agent._on_reply_delivered(False, hooks["speech_sequence"][0] + delivered_offset)
            await asyncio.sleep(1.2)
            agent_mod._m036_note_vad_mark(speaking, "start_of_speech", event, self.now_ms() / 1000.0)
            await asyncio.sleep(.56)
            agent_mod._m036_note_vad_mark(speaking, "end_of_speech", event, self.now_ms() / 1000.0)
            await asyncio.sleep(.5)
            contexts.append(await self.say_turn(hooks, answer, anchor - 20))
            await asyncio.sleep(1.0)
            return self.result(agent, client, hooks, contexts)
        finally:
            await self.close(hooks)

    def run_straddle(self, answer):
        async def scenario(clock):
            return await self.straddle(clock, answer=answer)
        baseline = self.run_virtual(scenario, _profile("off", **{S01: "off"}))
        for profile in (_profile("off", **{S01: "on"}), _profile("on", **{S01: "off"})):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, _profile("on", **{S01: "on"}))

    def test_an_answer_said_after_the_whole_question_is_credited(self):
        off, on = self.run_straddle("30 days.")
        self.assertEqual(off["keys"], ["k1"])
        self.assertIn("overlap_reask", off["overlap"])
        self.assertEqual(on["recovery"], ["overlap_answer_after_delivery"])
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertNotIn("overlap_reask", on["overlap"])

    def test_words_that_do_not_answer_it_still_get_the_question_again(self):
        off, on = self.run_straddle("I managed operations and trained staff.")
        self.assertNotIn("overlap_answer_after_delivery", on["recovery"])
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn("overlap_reask", on["overlap"])

    def run_case(self, **kwargs):
        async def scenario(clock):
            return await self.schedule(clock, **kwargs)
        baseline = self.run_virtual(scenario, _profile("off", **{S01: "off"}))
        for profile in (_profile("off", **{S01: "on"}), _profile("on", **{S01: "off"})):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, _profile("on", **{S01: "on"}))

    def test_a_stale_sdk_anchor_no_longer_turns_the_answer_into_an_overlap(self):
        off, on = self.run_case()
        # Baseline (and the bundle before this fix): routed as overlap, the
        # notice question asked again, the answer never credited.
        self.assertEqual(off["keys"], ["k1"])
        self.assertIn("overlap_reask", off["overlap"])
        # ON: the local VAD disproves the overlap; the answer is credited once.
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertEqual(off["recovery"], [])
        self.assertEqual(on["recovery"], ["overlap_anchor_disproved"])
        self.assertNotIn("overlap_reask", on["overlap"])
        self.assertNotIn("overlap_ask_capped", on["overlap"])
        self.assertEqual(on["interrupt_reasks"], {})
        self.assertEqual(on["boundaries"][-1][0], "k2")
        self.assertIn(("candidate", NOTICE_ANSWER), on["boundaries"][-1][3])

    def test_without_vad_evidence_the_sdk_verdict_stands(self):
        # No local VAD boundary since the previous turn: nothing is proven,
        # so the inherited overlap routing is unchanged even when ON.
        off, on = self.run_case(vad=False)
        self.assertEqual(on["keys"], off["keys"])
        # The rig's path exactly: S01 hands the delivered key to the router.
        self.assertEqual(on["recovery"], ["delivered_key_inherited"])
        self.assertIn("overlap_reask", on["overlap"])

    def test_speech_that_really_began_before_the_line_stays_an_overlap(self):
        # The VAD onset is before the line's first audio: a genuine overlap.
        off, on = self.run_case(onset_ms=-400)
        self.assertEqual(on["recovery"], ["delivered_key_inherited"])
        self.assertIn("overlap_reask", on["overlap"])
        self.assertEqual(on["keys"], ["k1"])

    def test_a_final_that_arrived_before_the_line_keeps_the_sdk_verdict(self):
        # Review F2 (897cb21a): "0.5" was finalised after the previous hook,
        # 0.78 s before "Sorry, I didn't quite catch that" began (here
        # 0.15 s), and dispatched only after the candidate's NEXT answer had
        # started (onsets after the line). Its
        # words predate the line: the SDK's overlap verdict stands, and the
        # words stay with the answer they continue (merged, not credited).
        off, on = self.run_case(final_before_anchor_ms=150)
        self.assertNotIn("overlap_anchor_disproved", on["recovery"])
        self.assertEqual(on["recovery"], ["delivered_key_inherited"])
        self.assertIn("overlap_reask", on["overlap"])
        self.assertEqual(on["keys"], off["keys"])

    def test_without_a_record_of_the_finals_nothing_is_proven(self):
        off, on = self.run_case(finals=False)
        self.assertNotIn("overlap_anchor_disproved", on["recovery"])
        self.assertIn("overlap_reask", on["overlap"])
        self.assertEqual(on["keys"], ["k1"])

    def test_a_stale_playout_of_an_older_line_does_not_stamp_the_delivery(self):
        # Review F6: only the LATEST line's uncut playout may stamp the
        # delivery time the after-delivery rule reads.
        async def scenario(clock):
            return await self.straddle(clock, answer=NOTICE_ANSWER, delivered_offset=-1)
        on = self.run_virtual(scenario, _profile("on", **{S01: "on"}))
        self.assertNotIn("overlap_answer_after_delivery", on["recovery"])
        self.assertIn("overlap_reask", on["overlap"])
        self.assertEqual(on["keys"], ["k1"])

    def test_tail_of_an_earlier_answer_plus_hesitation_is_not_credited(self):
        # Review F3: the merged straddle turn carries no notice answer.
        for answer in (
            "so that's my background. Okay, one second.",
            "and it was a three month project. Hmm, let me think.",
            "and I got promoted after two weeks there. Okay.",
        ):
            with self.subTest(answer=answer):
                off, on = self.run_straddle(answer)
                self.assertNotIn("overlap_answer_after_delivery", on["recovery"])
                self.assertEqual(on["keys"], ["k1"])
                self.assertIn("overlap_reask", on["overlap"])

    def test_the_merged_bank_and_new_answer_is_credited(self):
        # Lane G review finding 1 (drop_reconnect): the banked "30 days."
        # merged with the "30 days." said after the line played in full.
        off, on = self.run_straddle("30 days. 30 days.")
        self.assertEqual(on["recovery"], ["overlap_answer_after_delivery"])
        self.assertEqual(on["keys"], ["k1", "k2"])


class TestVadOverlapProof(unittest.TestCase):
    def marks(self, *rows):
        return list(rows)

    def test_proof_needs_an_onset_after_the_anchor_and_no_open_segment(self):
        # Review F2: the proof now also needs the record of the STT finals;
        # here the turn's only final arrives after the anchor (14.3 s).
        prove = functools.partial(agent_mod._m036_vad_disproves_overlap, finals=[14_300])
        anchor = 10_000
        after = self.marks(("end", 8_000, 8_000), ("start", 13_500, 13_600), ("end", 14_200, 14_200))
        self.assertTrue(prove(after, 9_000, anchor))
        # An onset before the anchor in the window: a real overlap.
        self.assertFalse(prove(self.marks(("start", 9_500, 9_600), ("end", 14_200, 14_200)), 9_000, anchor))
        # Mid-speech at the anchor and still speaking after the previous hook.
        self.assertFalse(prove(self.marks(("start", 7_000, 7_100), ("start", 13_500, 13_600)), 9_000, anchor))
        self.assertFalse(prove(self.marks(("start", 9_800, 9_900), ("end", 10_600, 10_600),
                                          ("start", 13_500, 13_600)), 10_300, anchor))
        # over_talker: the earlier "30 days." straddled the line's first audio
        # but ended (10.6 s) before the previous hook committed it (11.2 s).
        self.assertTrue(prove(self.marks(("start", 9_800, 9_900), ("end", 10_600, 10_600),
                                         ("start", 13_500, 13_600), ("end", 14_200, 14_200)), 11_200, anchor))
        # No onset since the previous hook: nothing to prove with.
        self.assertFalse(prove(self.marks(("start", 13_500, 8_500)), 9_000, anchor))
        self.assertFalse(prove([], 9_000, anchor))
        self.assertFalse(prove(None, 9_000, anchor))
        self.assertFalse(prove(after, 9_000, None))
        # A truncated history with nothing before the anchor proves nothing.
        full = [("start", 13_500 + i, 13_600 + i) for i in range(agent_mod._M036_VAD_MARKS_MAX)]
        self.assertFalse(prove(full, 9_000, anchor))

    def test_words_of_this_turn_that_predate_the_line_keep_the_sdk_verdict(self):
        prove = agent_mod._m036_vad_disproves_overlap
        anchor = 10_000
        after = [("end", 8_000, 8_000), ("start", 13_500, 13_600), ("end", 14_200, 14_200)]
        # No record of the finals: nothing is proven.
        self.assertFalse(prove(after, 9_000, anchor))
        self.assertFalse(prove(after, 9_000, anchor, finals=None))
        self.assertTrue(prove(after, 9_000, anchor, finals=[]))
        # A final arrived between the previous hook and the line's first audio.
        self.assertFalse(prove(after, 9_000, anchor, finals=[9_600, 14_300]))
        self.assertFalse(prove(after, 9_000, anchor, finals=[10_000]))
        # Finals at or before the previous hook belong to the earlier turn.
        self.assertTrue(prove(after, 9_000, anchor, finals=[9_000, 14_300]))

    def test_real_marks_of_897cb21a(self):
        # Review F2, lane F's own rig run (new897/897cb21a): "0.5" said in
        # 213.12-214.06, finalised at 214.63, bot line first audio 215.41,
        # turn dispatched at 224.19 after the NEXT answer (221.38-223.65).
        def ms(seconds):
            return int(round(seconds * 1000))
        marks = [
            ("start", ms(213.12), ms(213.20)), ("end", ms(214.06), ms(214.06)),
            ("start", ms(221.38), ms(221.45)), ("end", ms(222.11), ms(222.11)),
            ("start", ms(222.46), ms(222.53)), ("end", ms(223.65), ms(223.65)),
        ]
        finals = [ms(214.63), ms(222.6), ms(224.1)]
        self.assertFalse(agent_mod._m036_vad_disproves_overlap(
            marks, ms(214.59), ms(215.41), finals=finals))
        # Speech that started before the previous hook and ended between the
        # hook and the line belongs to this turn and predates the line.
        marks = [
            ("start", ms(10.0), ms(10.1)), ("end", ms(11.0), ms(11.0)),
            ("start", ms(11.6), ms(11.7)), ("end", ms(12.4), ms(12.4)),
            ("start", ms(15.0), ms(15.1)), ("end", ms(15.8), ms(15.8)),
        ]
        self.assertFalse(agent_mod._m036_vad_disproves_overlap(
            marks, ms(11.8), ms(13.0), finals=[ms(16.3)]))

    def test_final_marks_are_bounded_content_free_and_never_raise(self):
        speaking = {"value": False}
        for i in range(agent_mod._M036_VAD_MARKS_MAX + 5):
            agent_mod._m036_note_final_mark(speaking, 100.0 + i)
        finals = speaking["m036_final_marks"]
        self.assertEqual(len(finals), agent_mod._M036_VAD_MARKS_MAX)
        self.assertEqual(finals[-1], int(round((100.0 + agent_mod._M036_VAD_MARKS_MAX + 4) * 1000)))
        self.assertTrue(all(isinstance(at, int) for at in finals))
        agent_mod._m036_note_final_mark(None, 1.0)
        agent_mod._m036_note_final_mark(speaking, "bad")

    def test_marks_are_bounded_content_free_and_never_raise(self):
        speaking = {"value": False}
        event = types.SimpleNamespace(speech_duration=0.25, inference_duration=0.05)
        for i in range(agent_mod._M036_VAD_MARKS_MAX + 10):
            agent_mod._m036_note_vad_mark(speaking, "start_of_speech", event, 100.0 + i)
        marks = speaking["m036_vad_marks"]
        self.assertEqual(len(marks), agent_mod._M036_VAD_MARKS_MAX)
        self.assertEqual(marks[-1], ("start", int(round((100.0 + 73 - 0.3) * 1000)), 173_000))
        agent_mod._m036_note_vad_mark(speaking, "inference_done", event, 1.0)
        self.assertEqual(len(speaking["m036_vad_marks"]), agent_mod._M036_VAD_MARKS_MAX)
        agent_mod._m036_note_vad_mark(None, "start_of_speech", event, 1.0)
        agent_mod._m036_note_vad_mark(speaking, "end_of_speech", object(), "bad")


class TestPresenceReplyAnswers(unittest.TestCase):
    def test_real_replies_after_the_silence_prompt(self):
        notice = "What is your notice period?"
        ctc = "What is your current yearly CTC, not including any variable pay?"
        with patch.dict("os.environ", _profile("on", **{S06: "on"})):
            for question, reply, expected in (
                (notice, "30 days.", True),         # over_talker, corrects_answer, slow_long_pauses
                (ctc, "5. 0.5 5.5", True),          # 897cb21a (STT merged "5." "0.5" "5.5")
                (ctc, "5.5", True),
                (notice, "Yes, I'm still here.", False),
                (notice, "I'm here now.", False),
                (notice, "Hello?", False),
                (notice, "Yes.", False),
                ("Are you comfortable with day shifts?", "Yes.", False),
                ("Are you comfortable with day shifts?", "Yes, I'm here.", False),
                (notice, "Sorry, can you repeat the question?", False),
                (notice, "", False),
                # Review F1: presence talk is not an answer.
                (notice, "Haan ji, bolo.", False),
                (notice, "Yes, I was talking to my manager for two minutes.", False),
                (notice, "I'm here, the voice was cutting for 2 seconds.", False),
                (notice, "Yes, give me one second.", False),
                (notice, "I was on leave for two weeks, sorry.", False),
                (ctc, "I'm here, the voice was cutting for 2 seconds.", False),
                (ctc, "Haan, one second.", False),
                (POLAR, "Yeah, sorry, I was thinking.", False),
                (POLAR, "Yes, sorry, there was some network issue.", False),
                (POLAR, "Yes, give me a second.", False),
                (POLAR, "Yes.", False),
                # Positive evidence is still an answer.
                (notice, "Yes, I'm here. My notice period is two months.", True),
                (notice, "Sorry about that, it's 30 days.", True),
                (notice, "Immediately.", True),
                (ctc, "Around 6 LPA.", True),
                (ctc, "My current CTC is 5.5 lakhs.", True),
                (POLAR, "Yes, I'm fine with night shifts.", True),
                (POLAR, "No, I can't do night shifts.", True),
                ("Which city are you based in right now?", "I stay in Whitefield, Bangalore.", True),
                ("Which city are you based in right now?", "Yes, I'm here.", False),
            ):
                with self.subTest(reply=reply, question=question):
                    self.assertEqual(phone.phone_presence_reply_answers(question, reply), expected)

    def test_strict_evidence_for_merged_straddle_turns(self):
        notice = "What is your notice period?"
        with patch.dict("os.environ", _profile("on", **{S01: "on"})):
            for question, text, expected in (
                (notice, "30 days. 30 days.", True),
                (notice, "so that's my background. Okay, one second.", False),
                (notice, "and it was a three month project. Hmm, let me think.", False),
                (notice, "and I got promoted after two weeks there. Okay.", False),
                (POLAR, "yes I loved that team. Hmm, okay.", False),
                ("Which city are you based in right now?", "and the office was in Pune. Okay.", False),
            ):
                with self.subTest(text=text):
                    self.assertEqual(phone.phone_owed_answer_strict_evidence(question, text), expected)


class TestDriftNoticeValve(unittest.TestCase):
    """Review F4 (pause_then_resume, lane F tree): "30 days." after a line
    that drifted off the notice question was asked again twice."""

    def test_pure_rule(self):
        notice = "What is your notice period?"
        drift = "Ah, my mistake, go on, I'm listening. What else did the role involve?"
        rule = phone.phone_drift_notice_answer_covers
        self.assertTrue(rule(notice, "30 days.", drift))
        self.assertTrue(rule(notice, "Two months.", "Thanks for clarifying that."))
        # The drifted line itself asked for a duration: the answer is its own.
        self.assertFalse(rule(notice, "Six months.", "And how long were you in that role?"))
        self.assertFalse(rule(notice, "Two months.", "Have you worked in sales before?"))
        self.assertFalse(rule(notice, "Two months.", "And what experience do you have with CRM tools?"))
        # today's short_no: the drifted yes/no line about the role.
        self.assertTrue(rule(notice, "30 days", "No worries at all. Just so I understand, does that "
                                                "mean you'd rather not share details about your recent role right now?"))
        self.assertFalse(rule(notice, "I handled that for 30 days.", drift))
        self.assertFalse(rule(notice, "It was a three month project.", drift))
        self.assertFalse(rule(notice, "Yes.", drift))
        # Compensation keeps the inherited labelled-slot valve.
        self.assertFalse(rule("What is your current yearly CTC?", "5.5", drift))
        self.assertFalse(rule(None, "30 days.", drift))


class TestPresenceReplyIsCredited(_Rig):
    """over_talker / 897cb21a: the answer to "Are you still there?" re-asked."""

    async def schedule(self, clock, *, reply):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            contexts = [await self.say_turn(hooks, ROLE_ANSWER)]
            await asyncio.sleep(.3)
            notice_line = agent._endpointing_reply_snapshot.get("fallback") or ""
            self.deliver(hooks, notice_line, self.now_ms())
            hooks["agent_listening"].set()
            for _ in range(400):
                await asyncio.sleep(.1)
                if phone.PHONE_SILENCE_PROMPT_TEXT in session.spoken:
                    break
            prompted = phone.PHONE_SILENCE_PROMPT_TEXT in session.spoken
            await asyncio.sleep(1.0)
            contexts.append(await self.say_turn(hooks, reply))
            await asyncio.sleep(1.0)
            out = self.result(agent, client, hooks, contexts)
            out["prompted"] = prompted
            return out
        finally:
            await self.close(hooks)

    def run_case(self, reply, on_profile):
        async def scenario(clock):
            return await self.schedule(clock, reply=reply)
        baseline = self.run_virtual(scenario, _profile("off", **{S06: "off"}))
        for profile in (_profile("off", **{S06: "on"}), _profile("on", **{S06: "off"})):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, on_profile)

    def test_an_answer_to_the_presence_prompt_is_credited_not_asked_again(self):
        for on_profile in (_profile("on", **{S06: "on"}), _profile("on", **{S06: "on", S01: "on"})):
            with self.subTest(profile=sorted(k for k, v in on_profile.items() if v == "on")):
                off, on = self.run_case(NOTICE_ANSWER, on_profile)
                self.assertTrue(off["prompted"])
                self.assertTrue(on["prompted"])
                # Baseline: the question asked again, the answer not credited.
                self.assertEqual(off["keys"], ["k1"])
                self.assertIn("What is your notice period?", off["instructions"][-1])
                # ON: credited once on the owed key; the call moves on.
                self.assertEqual(on["presence"], ["presence_reply_answered"])
                self.assertEqual(on["keys"], ["k1", "k2"])
                self.assertIn(("candidate", NOTICE_ANSWER), on["boundaries"][-1][3])

    def test_a_bare_presence_reply_still_gets_the_question_again(self):
        off, on = self.run_case("Yes, I'm still here.", _profile("on", **{S06: "on"}))
        self.assertEqual(on["presence"], [])
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn("What is your notice period?", on["instructions"][-1])

    def test_presence_talk_is_never_credited_as_the_notice_answer(self):
        # Review F1: with S06+S01 and with the full bundle, as the baseline.
        for reply in (
            "Haan ji, bolo.",
            "Yes, I was talking to my manager for two minutes.",
            "I'm here, the voice was cutting for 2 seconds.",
        ):
            for on_profile in (_profile("on", **{S06: "on", S01: "on"}), ALL_ON):
                with self.subTest(reply=reply, all_on=on_profile is ALL_ON):
                    off, on = self.run_case(reply, on_profile)
                    self.assertEqual(on["presence"], [])
                    self.assertEqual(on["keys"], ["k1"])


class TestPresenceReplyPolarQuestion(TestPresenceReplyIsCredited):
    """Review F1: after "Are you still there?" a "Yes, sorry, ..." is a
    presence reply, not a YES to the owed yes/no question."""

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": "k1", "text": "Tell me about your recent role.", "mandatory": True, "hint": None},
            {"key": "k2", "text": POLAR, "mandatory": True, "hint": None},
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = "Tell me about your recent role."
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def test_an_answer_to_the_presence_prompt_is_credited_not_asked_again(self):
        off, on = self.run_case("Yes, I'm fine with night shifts.", ALL_ON)
        self.assertEqual(on["presence"], ["presence_reply_answered"])
        self.assertEqual(on["keys"], ["k1", "k2"])

    def test_a_bare_presence_reply_still_gets_the_question_again(self):
        for reply in ("Yeah, sorry, I was thinking.", "Yes, sorry, there was some network issue.",
                      "Yes, give me a second."):
            with self.subTest(reply=reply):
                off, on = self.run_case(reply, ALL_ON)
                self.assertEqual(on["presence"], [])
                self.assertEqual(on["keys"], ["k1"])

    def test_presence_talk_is_never_credited_as_the_notice_answer(self):
        pass  # notice-only; the yes/no cases are above


class TestDriftNoticeValveCoordinator(_Rig):
    """pause_then_resume (lane F tree, 2026-11-29): the notice line drifted
    ("Ah, my mistake, go on, I'm listening. What else did the role
    involve?") and the candidate said "30 days."; the delivery gate asked
    the notice question again, twice."""

    DRIFT = "Ah, my mistake, go on, I'm listening. What else did the role involve?"

    async def schedule(self, clock, *, answer):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            contexts = [await self.say_turn(hooks, ROLE_ANSWER)]
            await asyncio.sleep(.3)
            self.deliver(hooks, self.DRIFT, self.now_ms())
            await asyncio.sleep(2.0)
            contexts.append(await self.say_turn(hooks, answer))
            await asyncio.sleep(1.0)
            out = self.result(agent, client, hooks, contexts)
            out["gate"] = _categories(hooks, "phone_delivery_gate")
            out["valve"] = [c for c in _categories(hooks, "phone_essential_repair")
                            if c == "drift_notice_answer_credited"]
            return out
        finally:
            await self.close(hooks)

    def run_case(self, answer):
        async def scenario(clock):
            return await self.schedule(clock, answer=answer)
        s07_on = _profile("on", **{S06: "on", S07: "on"})
        baseline = self.run_virtual(scenario, _profile("off", **{S06: "off", S07: "off"}))
        for profile in (_profile("off", **{S06: "on", S07: "on"}), _profile("on", **{S06: "on", S07: "off"})):
            self.assertEqual(self.run_virtual(scenario, profile), baseline, profile)
        return baseline, self.run_virtual(scenario, s07_on), self.run_virtual(scenario, ALL_ON)

    def test_a_bare_notice_answer_after_a_drifted_line_is_credited(self):
        off, on, all_on = self.run_case(NOTICE_ANSWER)
        self.assertIn("mandatory_ask_drift_reask", off["gate"])
        self.assertEqual(off["keys"], ["k1"])
        for arm in (on, all_on):
            self.assertNotIn("mandatory_ask_drift_reask", arm["gate"])
            self.assertEqual(arm["valve"], ["drift_notice_answer_credited"])
            self.assertEqual(arm["keys"], ["k1", "k2"])
            self.assertIn(("candidate", NOTICE_ANSWER), arm["boundaries"][-1][3])

    def test_a_non_answer_after_a_drifted_line_still_gets_the_question(self):
        off, on, all_on = self.run_case("I also trained the new staff.")
        for arm in (off, on, all_on):
            self.assertIn("mandatory_ask_drift_reask", arm["gate"])
            self.assertEqual(arm["keys"], ["k1"])
        self.assertEqual(on["valve"], [])


if __name__ == "__main__":
    unittest.main()
