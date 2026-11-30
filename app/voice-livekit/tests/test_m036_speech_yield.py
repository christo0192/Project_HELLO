"""M036 lane B: sustained-speech yield, false-yield recovery, held short input,
and the S01 played-duration bound (defect 2). No providers, audio or DB.

Built from the 2026-11-29 evidence: rig real call 00ace925 (the caller starts a
38 s answer as the bot starts a 12.5 s line and the bot is never cut; on
livekit-agents 1.6.4 a barge-in needs three words in the CURRENT transcript and
the Sarvam stream only emits finals), simulator d7b4b9f8 ON (q3 cut 1.7 s in
yet credited as heard and advanced; "Yes, certainly." held over the next line
for 15 s until "Are you still there?").
"""
from __future__ import annotations

import ast
import asyncio
import inspect
import os

import sys
import types
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from tests.test_m036_timing_bank import _FIRST, _VirtualCoordinatorTest
from tests.test_phone_gate import _FakeSpeech

import agent as agent_mod
import phone
import phone_m036_bundle
import phone_recovery
import phone_speech_yield as sy
import phone_stale_cancel as sc

_VL = Path(__file__).resolve().parents[1]
_REPO = _VL.parents[1]
FLAG = "PHONE_SUSTAINED_SPEECH_YIELD"

#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
         "PHONE_FOLLOWUP_WORDING": "fixed"}


def _profile(master, s01, s02, s18):
    names = ("PHONE_M036_BUNDLE", "PHONE_INTERRUPTED_CREDIT_GUARD",
             "PHONE_WATCHDOG_SPEECH_PAUSE", FLAG)
    return {**_BASE, **dict(zip(names, ("on" if v else "off" for v in (master, s01, s02, s18))))}


OFF = _profile(False, False, False, False)
MASTER_OFF_ALL_ON = _profile(False, True, True, True)
PREREQ = _profile(True, True, True, False)
ON = _profile(True, True, True, True)
S01_OFF = _profile(True, False, True, True)
S02_OFF = _profile(True, True, False, True)

#: VAD inference window (Silero, 512 samples at 16 kHz).
WINDOW = 0.032


class _Handle(_FakeSpeech):
    """A SpeechHandle shape: interruptible flag, done() after interruption."""

    def __init__(self, *, allow=True):
        super().__init__()
        self.allow_interruptions = allow
        self._done = False

    def interrupt(self, *, force=False):
        if not force and not self.allow_interruptions:
            raise RuntimeError("This generation handle does not allow interruptions")
        super().interrupt(force=force)
        self._done = True
        return self

    def done(self):
        return self._done


def _windows(pattern):
    """Expand ``[(seconds, voiced), ...]`` into per-window (voiced) flags."""
    out = []
    for seconds, voiced in pattern:
        out += [voiced] * max(1, round(seconds / WINDOW))
    return out


# ═════════════════════════════════════════════════════════════════════════
# Unit layer: the yield decision on injected state
# ═════════════════════════════════════════════════════════════════════════

class _Rig:
    def __init__(self, *, flags=True, speaking=True, blocked=None, allow=True,
                 source="generate_reply", threshold=1.2, max_false=2, held_answers=None):
        self.now = 100.0
        self.flags = flags
        self.bot = speaking
        self.blocked = blocked
        self.exchange = 1
        self.candidate = False
        self.logged = []
        self.yielded = []
        self.commits = []
        self.handle = _Handle(allow=allow)
        optional = {} if held_answers is None else {"held_answers": held_answers}
        self.owner = sy.SpeechYield(
            clock=lambda: self.now, log=lambda level, **f: self.logged.append(f),
            current_speech=lambda: self.handle, bot_speaking=lambda: self.bot,
            blocked=lambda: self.blocked, flags_on=lambda: self.flags,
            exchange=lambda: self.exchange, candidate_speaking=lambda: self.candidate,
            on_yield=lambda handle, record: self.yielded.append((handle, record)),
            commit_held=lambda: self.commits.append(self.now),
            threshold=threshold, max_false=max_false, **optional,
        )
        self.owner.on_speech_created(types.SimpleNamespace(speech_handle=self.handle, source=source))

    def segment(self, pattern, *, probability=True):
        """Feed one VAD speech segment: start, windows, end."""
        self.owner.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), self.now)
        duration = 0.05
        for voiced in _windows(pattern):
            self.now += WINDOW
            duration += WINDOW
            fields = dict(speaking=True, speech_duration=duration, silence_duration=0.0,
                          raw_accumulated_silence=0.0 if voiced else WINDOW)
            if probability:
                fields["probability"] = 0.9 if voiced else 0.1
            self.owner.on_vad("inference_done", types.SimpleNamespace(**fields), self.now)
        self.owner.on_vad("end_of_speech", types.SimpleNamespace(speech_duration=duration), self.now)


class TestFlagAndConfig(unittest.TestCase):
    def test_literal_flag_requires_master_and_child_trimmed_on(self):
        cases = [({}, False), ({"PHONE_M036_BUNDLE": "on"}, False), ({FLAG: "on"}, False),
                 ({"PHONE_M036_BUNDLE": " On ", FLAG: " ON "}, True),
                 ({"PHONE_M036_BUNDLE": "on", FLAG: "true"}, False),
                 ({"PHONE_M036_BUNDLE": "off", FLAG: "on"}, False)]
        for env, expected in cases:
            with self.subTest(env=env), patch.dict(os.environ, {**_BASE, "PHONE_M036_BUNDLE": "off",
                                                                 FLAG: "off", **env}):
                self.assertIs(sy.sustained_speech_yield_enabled(), expected)
        source = inspect.getsource(sy.sustained_speech_yield_enabled)
        self.assertIn('os.getenv("PHONE_SUSTAINED_SPEECH_YIELD")', source)
        self.assertIn("phone_m036_bundle.master_on()", source)

    def test_thresholds_are_bounded_with_safe_defaults(self):
        for raw, expected in (("", 1.2), ("1.5", 1.5), ("0.79", 1.2), ("3.01", 1.2), ("x", 1.2),
                              ("nan", 1.2), ("0.8", 0.8), ("3", 3.0)):
            with self.subTest(raw=raw), patch.dict(os.environ, {"PHONE_SPEECH_YIELD_SEC": raw}):
                self.assertEqual(sy.yield_after_sec(), expected)
        for raw, expected in (("", 2), ("0", 0), ("10", 10), ("11", 2), ("-1", 2), ("1.5", 2)):
            with self.subTest(raw=raw), patch.dict(os.environ, {"PHONE_SPEECH_YIELD_MAX_FALSE": raw}):
                self.assertEqual(sy.max_false_yields(), expected)

    def test_inert_without_prerequisites(self):
        self.assertEqual(sy.inert_reason(credit_guard=False, recovery=True), "requires_credit_guard")
        self.assertEqual(sy.inert_reason(credit_guard=True, recovery=False), "requires_recovery_owner")
        self.assertIsNone(sy.inert_reason(credit_guard=True, recovery=True))

    def test_declared_like_every_bundle_child(self):
        child = next(c for c in phone_m036_bundle.CHILDREN if c.name == FLAG)
        self.assertEqual(child.requires, (phone_m036_bundle.S01, phone_m036_bundle.S02))
        self.assertIn(f'{FLAG}=off', (_VL / ".env.example").read_text(encoding="utf-8"))
        toml = (_VL / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertIn(f'{FLAG} = "off"', toml)
        self.assertNotIn(FLAG, (_VL / "fly.toml").read_text(encoding="utf-8"))
        schema = (_REPO / "config" / "environment.schema.json").read_text(encoding="utf-8")
        for name in (FLAG, "PHONE_SPEECH_YIELD_SEC", "PHONE_SPEECH_YIELD_MAX_FALSE"):
            self.assertIn(f'"{name}"', schema)
        profile = (_REPO / "config" / "m036-bundle-profile.json").read_text(encoding="utf-8")
        self.assertIn(f'"name": "{FLAG}"', profile)
        runbook = (_REPO / "docs" / "runbooks" / "phone-m036-bundle.md").read_text(encoding="utf-8")
        self.assertIn(f"`{FLAG}`", runbook)
        self.assertIn(("PHONE_SPEECH_YIELD_SEC", "1.2"), phone_m036_bundle.CONFIG_DEFAULTS)
        self.assertIn(("PHONE_SPEECH_YIELD_MAX_FALSE", "2"), phone_m036_bundle.CONFIG_DEFAULTS)

    def test_log_fields_stay_on_the_allowlist(self):
        rig = _Rig()
        rig.segment([(1.4, True)])
        rig.owner.resolved_by_recovery(rig.handle)
        allowed = {"error_type", "error_category", "rejection_reason", "duration_sec", "option_count"}
        self.assertTrue(rig.logged)
        for fields in rig.logged:
            self.assertLessEqual(set(fields), allowed, fields)
            self.assertNotIn(" ", fields.get("error_category", ""))


class TestSustainedSpeech(unittest.TestCase):
    def test_continuous_speech_over_a_generated_line_yields_once(self):
        rig = _Rig()
        rig.segment([(3.0, True)])
        self.assertEqual(rig.handle.interrupt_calls, [False])  # exact handle, never forced
        self.assertEqual(len(rig.yielded), 1)
        record = rig.yielded[0][1]
        self.assertGreaterEqual(record.voiced, 1.2)
        self.assertLess(record.voiced, 1.2 + 2 * WINDOW)  # stops at the threshold, not later

    def test_each_backchannel_type_never_stops_the_line(self):
        shapes = {
            "hmm": [(0.4, True)],
            "okay": [(0.5, True)],
            "yes": [(0.35, True)],
            "cough": [(0.25, True), (0.1, False), (0.2, True)],
            "yeah_yeah_okay": [(0.3, True), (0.25, False), (0.3, True), (0.25, False), (0.35, True)],
            "noise_burst_under_threshold": [(1.1, True)],
            "breathy_gaps": [(0.2, True), (0.4, False)] * 4,
        }
        for name, pattern in shapes.items():
            with self.subTest(sound=name):
                rig = _Rig()
                rig.segment(pattern)
                self.assertEqual(rig.handle.interrupt_calls, [])
                self.assertEqual(rig.yielded, [])

    def test_gaps_inside_a_segment_do_not_count_as_voice(self):
        rig = _Rig()
        # 2.4 s segment, only 1.0 s of it voiced: under the threshold.
        rig.segment([(0.25, True), (0.35, False)] * 4)
        self.assertEqual(rig.yielded, [])

    def test_without_probability_raw_silence_marks_unvoiced_windows(self):
        rig = _Rig()
        rig.segment([(0.25, True), (0.35, False)] * 4, probability=False)
        self.assertEqual(rig.yielded, [])
        rig = _Rig()
        rig.segment([(1.5, True)], probability=False)
        self.assertEqual(len(rig.yielded), 1)

    def test_legal_and_fixed_copy_lines_never_yield(self):
        for label, kwargs in (("non_interruptible", dict(allow=False)),
                              ("say_line", dict(source="say"))):
            with self.subTest(line=label):
                rig = _Rig(**kwargs)
                rig.segment([(3.0, True)])
                self.assertEqual(rig.handle.interrupt_calls, [])
                self.assertEqual(rig.yielded, [])
                self.assertIn(f"refused_{'untracked_speech' if label == 'say_line' else label}",
                              rig.owner.counters)

    def test_marked_q1_say_line_yields_like_a_generated_reply(self):
        # Rig 2026-11-29 interrupt_every_line: the candidate talked 2.7 s over
        # the pre-loop Q1 (a say() line) and it was refused as untracked.
        rig = _Rig(source="say")
        rig.owner.mark_yieldable(rig.handle)
        rig.segment([(3.0, True)])
        self.assertEqual(rig.handle.interrupt_calls, [False])
        rig = _Rig(source="say", allow=False)
        rig.owner.mark_yieldable(rig.handle)
        rig.segment([(3.0, True)])
        self.assertEqual(rig.handle.interrupt_calls, [])  # still never a Legal line

    def test_only_q1_preloop_lines_are_marked(self):
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        self.assertEqual(source.count("m036_yield.mark_yieldable("), 1)
        self.assertIn('category in {"preloop_q1", "preloop_q1_respoken"}', source)

    def test_protected_phases_never_yield(self):
        for reason in ("gate", "closing", "qna", "callback", "withdrawal", "protected_phase",
                       "end_requested"):
            with self.subTest(blocked=reason):
                rig = _Rig(blocked=reason)
                rig.segment([(3.0, True)])
                self.assertEqual(rig.handle.interrupt_calls, [])
                self.assertIn(f"refused_{reason}", rig.owner.counters)

    def test_flag_off_or_bot_silent_never_yields(self):
        rig = _Rig(flags=False)
        rig.segment([(3.0, True)])
        self.assertEqual(rig.handle.interrupt_calls, [])
        rig = _Rig(speaking=False)
        rig.segment([(3.0, True)])
        self.assertEqual(rig.handle.interrupt_calls, [])

    def test_candidate_already_talking_when_the_bot_starts_yields_at_once(self):
        rig = _Rig(speaking=False)
        owner = rig.owner
        owner.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), rig.now)
        duration = 0.05
        for index in range(60):  # ~1.9 s of continuous speech
            rig.now += WINDOW
            duration += WINDOW
            if index == 50:
                rig.bot = True  # the reply starts playing over the candidate
            owner.on_vad("inference_done", types.SimpleNamespace(
                speaking=True, speech_duration=duration, probability=0.9), rig.now)
        self.assertEqual(rig.handle.interrupt_calls, [False])

    def test_double_barge_in_is_capped_per_exchange(self):
        rig = _Rig()
        rig.segment([(1.5, True)])
        rig.handle = _Handle()
        rig.owner.on_speech_created(types.SimpleNamespace(speech_handle=rig.handle, source="generate_reply"))
        rig.segment([(1.5, True)])
        third = rig.handle = _Handle()
        rig.owner.on_speech_created(types.SimpleNamespace(speech_handle=third, source="generate_reply"))
        rig.segment([(1.5, True)])
        self.assertEqual(len(rig.yielded), sy.MAX_YIELDS_PER_EXCHANGE)
        self.assertEqual(third.interrupt_calls, [])
        self.assertIn("refused_exchange_cap", rig.owner.counters)
        rig.exchange = 2  # a new logical exchange has its own allowance
        rig.segment([(1.5, True)])
        self.assertEqual(third.interrupt_calls, [False])

    def test_false_yields_turn_the_yield_off_for_the_call(self):
        rig = _Rig(max_false=2)
        for index in range(3):
            rig.exchange = index
            rig.handle = _Handle()
            rig.owner.on_speech_created(types.SimpleNamespace(speech_handle=rig.handle,
                                                              source="generate_reply"))
            rig.segment([(1.5, True)])
            rig.owner.resolved_by_recovery(rig.handle)
        self.assertEqual(len(rig.yielded), 2)
        self.assertTrue(rig.owner.disabled)
        self.assertEqual(rig.handle.interrupt_calls, [])

    def test_a_late_final_takes_a_no_words_false_yield_back(self):
        # Finalize review B8: the final simply landed after the re-ask began.
        rig = _Rig(max_false=1)
        rig.segment([(1.5, True)])
        rig.owner.resolved_by_recovery(rig.handle)
        self.assertEqual(rig.owner.false_yields, 1)
        self.assertTrue(rig.owner.disabled)
        rig.now += 1.0
        rig.owner.on_transcript("My notice period is thirty days.", is_final=True, now=rig.now)
        self.assertEqual(rig.owner.false_yields, 0)
        self.assertFalse(rig.owner.disabled)
        self.assertEqual(rig.owner.counters.get("false_taken_back"), 1)

    def test_an_answer_to_the_reask_is_not_a_late_final(self):
        for case in ("too_late", "new_speech", "backchannel_only"):
            with self.subTest(case=case):
                rig = _Rig()
                rig.segment([(1.5, True)])
                rig.owner.resolved_by_recovery(rig.handle)
                rig.now += 0.5
                if case == "new_speech":
                    rig.owner.on_vad("start_of_speech",
                                     types.SimpleNamespace(speech_duration=0.05), rig.now)
                if case == "too_late":
                    rig.now += sy.LATE_FINAL_SEC
                text = "Okay." if case == "backchannel_only" else "Thirty days."
                rig.owner.on_transcript(text, is_final=True, now=rig.now)
                self.assertEqual(rig.owner.false_yields, 1)

    def test_a_busy_recovery_owner_refuses_the_yield(self):
        rig = _Rig(blocked="recovery_owns")
        rig.segment([(3.0, True)])
        self.assertEqual(rig.handle.interrupt_calls, [])
        self.assertIn("refused_recovery_owns", rig.owner.counters)
        self.assertNotIn("unlisted", str(rig.logged))

    def test_backchannel_turn_after_a_yield_is_consumed_once(self):
        rig = _Rig()
        rig.segment([(1.5, True)])
        self.assertTrue(rig.owner.take_backchannel_turn(rig.handle, "Okay okay, yes."))
        self.assertFalse(rig.owner.take_backchannel_turn(rig.handle, "Okay."))
        self.assertEqual(rig.owner.false_yields, 1)
        rig2 = _Rig()
        rig2.segment([(1.5, True)])
        self.assertFalse(rig2.owner.take_backchannel_turn(
            rig2.handle, "My notice period is thirty days."))
        self.assertEqual(rig2.owner.false_yields, 0)
        self.assertFalse(rig2.owner.take_backchannel_turn(_Handle(), "Okay."))

    def test_backchannel_only_classifier(self):
        for text in ("Okay.", "Hmm hmm", "Yes, yes.", "mm-hmm", "Okay, sure. Right."):
            self.assertTrue(sy.backchannel_only(text), text)
        for text in ("", "   ", "...", "Thirty days.", "Yes, I can join in two weeks.",
                     "And e-commerce real estate business also. Hmm hmm"):
            self.assertFalse(sy.backchannel_only(text), text)


class TestHeldShortInput(unittest.TestCase):
    def run_async(self, coro):
        return asyncio.run(coro)

    def _held(self, *, interrupted=False, turn=False, candidate=False, blocked=None, flags=True,
              bot_after=False):
        async def scenario():
            rig = _Rig(blocked=blocked, flags=flags)
            # d7b4b9f8 ON: "Yes, certainly." final while the bot's question plays.
            rig.owner.on_transcript("Yes, certainly.", is_final=True, now=rig.now)
            if turn:
                rig.owner.on_turn()
            rig.bot = bot_after
            rig.candidate = candidate
            rig.owner.on_line_done(interrupted=interrupted, now=rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC - 0.2)
            early = list(rig.commits)
            await asyncio.sleep(0.4)
            await asyncio.gather(*rig.owner.retire(), return_exceptions=True)
            return early, rig.commits, rig.owner.counters
        return self.run_async(scenario())

    def test_held_final_is_committed_after_quiet(self):
        early, commits, counters = self._held()
        self.assertEqual(early, [])  # never before the quiet grace
        self.assertEqual(len(commits), 1)
        self.assertEqual(counters.get("held_released"), 1)

    def test_nothing_released_when_a_turn_already_took_it(self):
        self.assertEqual(self._held(turn=True)[1], [])

    def test_nothing_released_over_the_candidate_or_a_new_line(self):
        self.assertEqual(self._held(candidate=True)[1], [])
        self.assertEqual(self._held(bot_after=True)[1], [])

    def test_interrupted_line_and_closing_phases_release_nothing(self):
        self.assertEqual(self._held(interrupted=True)[1], [])
        for reason in sorted(sy.HELD_REFUSED):
            with self.subTest(blocked=reason):
                self.assertEqual(self._held(blocked=reason)[1], [])
        # A held answer to a Q&A or name-confirm line is still answered.
        self.assertEqual(len(self._held(blocked="qna")[1]), 1)

    def test_backchannel_only_held_final_stays_with_the_sdk(self):
        # Rig 2026-11-29 constant_backchannels: "Yes, okay." over Q1 must not
        # become the answer; it joins the candidate's next words as today.
        async def scenario(text):
            rig = _Rig()
            rig.owner.on_transcript(text, is_final=True, now=rig.now)
            rig.bot = False
            rig.owner.on_line_done(interrupted=False, now=rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC + 0.2)
            return rig.commits, rig.owner.counters
        for text in ("Yes, okay.", "Mm-hmm.", "Okay okay."):
            with self.subTest(text=text):
                commits, counters = asyncio.run(scenario(text))
                self.assertEqual(commits, [])
                self.assertEqual(counters.get("held_refused_backchannel"), 1)
        self.assertEqual(len(asyncio.run(scenario("Yes, certainly."))[0]), 1)

    def test_the_held_answers_predicate_decides_bare_replies(self):
        # Finalize review B2: "Yes." over a yes/no question must not wait
        # for the silence ladder; the coordinator's predicate decides.
        async def scenario(decide, text):
            rig = _Rig(held_answers=decide)
            rig.owner.on_transcript(text, is_final=True, now=rig.now)
            rig.bot = False
            rig.owner.on_line_done(interrupted=False, now=rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC + 0.2)
            return rig.commits, rig.owner.counters

        def boom(_text):
            raise ValueError("predicate fault")
        self.assertEqual(len(asyncio.run(scenario(lambda _t: True, "Yes."))[0]), 1)
        commits, counters = asyncio.run(scenario(lambda _t: False, "Yes, certainly."))
        self.assertEqual(commits, [])
        self.assertEqual(counters.get("held_refused_backchannel"), 1)
        self.assertEqual(asyncio.run(scenario(boom, "Yes."))[0], [])  # unknown: today's hold

    def test_only_a_final_the_sdk_really_holds_is_tracked(self):
        # Finalize review B7: over a non-interruptible line (or one already
        # interrupted) the SDK commits or drops the words itself; releasing
        # afterwards would commit an empty turn and latch its turn flag.
        async def scenario(**kwargs):
            rig = _Rig(**kwargs)
            rig.owner.on_transcript("I have a question about that", is_final=True, now=rig.now)
            rig.bot = False
            rig.owner.on_line_done(interrupted=False, now=rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC + 0.3)
            return rig.commits, rig.owner.held_mono
        self.assertEqual(asyncio.run(scenario(allow=False)), ([], None))

        async def interrupted():
            rig = _Rig()
            rig.handle.interrupted = True
            rig.owner.on_transcript("Yes, certainly.", is_final=True, now=rig.now)
            return rig.owner.held_mono
        self.assertIsNone(asyncio.run(interrupted()))

    def test_nothing_held_by_the_sdk_is_never_committed(self):
        async def scenario():
            rig = _Rig()
            rig.owner._commit_held = lambda: False  # the SDK's transcript is empty
            rig.owner.on_transcript("Yes, certainly.", is_final=True, now=rig.now)
            rig.bot = False
            rig.owner.on_line_done(interrupted=False, now=rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC + 0.2)
            return rig.owner.counters
        counters = asyncio.run(scenario())
        self.assertEqual(counters.get("held_refused_nothing_held"), 1)
        self.assertNotIn("held_released", counters)

    def test_candidate_resuming_before_release_keeps_the_sdk_turn(self):
        async def scenario():
            rig = _Rig()
            rig.owner.on_transcript("Yes, certainly.", is_final=True, now=rig.now)
            rig.bot = False
            rig.owner.on_line_done(interrupted=False, now=rig.now)
            await asyncio.sleep(0.5)
            rig.owner.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC)
            return rig.commits
        self.assertEqual(asyncio.run(scenario()), [])

    def test_flag_off_releases_nothing(self):
        self.assertEqual(self._held(flags=False)[1], [])

    def test_final_after_the_line_is_not_held(self):
        async def scenario():
            rig = _Rig(speaking=False)
            rig.owner.on_transcript("Yes.", is_final=True, now=rig.now)
            rig.owner.on_line_done(interrupted=False, now=rig.now)
            await asyncio.sleep(sy.HELD_RELEASE_SEC + 0.2)
            return rig.commits
        self.assertEqual(asyncio.run(scenario()), [])


# ═════════════════════════════════════════════════════════════════════════
# Coordinator layer: the real coordinator on the S12 virtual clock
# ═════════════════════════════════════════════════════════════════════════

_LINE = "Thanks for sharing. What is your notice period?"
#: d7b4b9f8 ON q4, the question "Yes, certainly." was held over.
_D7B_Q4 = ("Have you worked day shifts before, and would you be comfortable doing them from "
           "the Koramangala Bangalore office?")
_Q2_OPEN = "What is your notice period?"


class _YieldCoordinatorCase(_VirtualCoordinatorTest):
    def run_case(self, profile, **kwargs):
        return self.run_virtual(lambda clock: self._scenario(clock, **kwargs), profile)

    async def _turn(self, hooks, text):
        context = types.SimpleNamespace(items=[])
        stopped = False
        try:
            await hooks["on_native_turn"](text, types.SimpleNamespace(text_content=text), context)
        except sys.modules["livekit.agents"].StopResponse:
            stopped = True
        return context, stopped

    async def _scenario(self, clock, *, speech=3.0, finals=(), allow=True, settle=9.0,
                        played_words=4, mid_finals=(), busy_recovery=False):
        speaking = {"value": False}
        ended = asyncio.Event()
        agent, session, state, client, hooks = await self.coordinator(
            call_metrics=agent_mod._new_phone_call_metrics(),
            candidate_speaking=speaking, candidate_speech_ended=ended,
        )
        session.commit_user_turn = MagicMock(return_value=None)
        origin = clock.now_s
        says = []
        original_say = session.say

        def say(text, **kwargs):
            says.append((round(clock.now_s - origin, 3), text))
            asyncio.get_running_loop().call_later(0.3, hooks["speech_first_audio"].set)
            return original_say(text, **kwargs)
        session.say = say
        marks = {}
        result = {"stopped": None, "instruction": None}
        try:
            hooks["assistant_delivery_complete"].set()
            await self._turn(hooks, _FIRST)
            await agent._on_reply_expected()
            # The advance reply (asks k2) is generated and starts playing.
            handle = _Handle(allow=allow)
            hooks["speech_sequence"][0] += 1
            hooks["reply_handle"][0] = handle
            event = types.SimpleNamespace(speech_handle=handle, source="generate_reply")
            sc.dispatch_speech_created(agent, event)
            sy.dispatch_speech_created(agent, event)
            hooks["reply_started"].set()
            hooks["speech_first_audio"].set()
            hooks["assistant_delivery_complete"].clear()
            session.agent_state = "speaking"
            session.current_speech = handle
            await asyncio.sleep(0.4)

            def vad(kind, **fields):
                ev = types.SimpleNamespace(**fields)
                now = agent_mod._monotonic()
                phone_recovery.note_vad_event(speaking, kind, ev, now)
                sc.dispatch_vad(agent, kind, ev, now)
                sy.dispatch_vad(agent, kind, ev, now)

            # The candidate starts a long answer over the line.
            busy = None
            if busy_recovery:
                # Another S02 episode owns the call (no one could own a re-ask).
                busy = phone_recovery.Episode(999, -1, -1, -1, "screening", True,
                                              agent_mod._monotonic())
                agent._m036_yield_recovery.active = busy
            speaking["value"] = True
            marks["speech_start"] = round(clock.now_s - origin, 3)
            vad("start_of_speech", speech_duration=0.05)
            elapsed = 0.05
            pending_mid = sorted(mid_finals)
            while elapsed < speech - 1e-9:
                await asyncio.sleep(WINDOW)
                elapsed += WINDOW
                vad("inference_done", speaking=True, speech_duration=elapsed,
                    silence_duration=0.0, probability=0.9)
                while pending_mid and pending_mid[0][0] <= elapsed:
                    # A final inside a monologue (Sarvam emits one per pause).
                    ev = types.SimpleNamespace(transcript=pending_mid.pop(0)[1], is_final=True)
                    phone_recovery.note_transcript_activity(speaking, agent_mod._monotonic())
                    sc.dispatch_transcript(agent, ev)
                    sy.dispatch_transcript(agent, ev, agent_mod._monotonic())
                if handle.interrupted and "yield" not in marks:
                    marks["yield"] = round(clock.now_s - origin, 3)
                    # The SDK stops the line: listening, interrupted item stored.
                    session.agent_state = "listening"
                    session.current_speech = None
                    hooks["latest_assistant"][0] = (
                        phone.INTERRUPTED_QUESTION_PREFIX + " ".join(_LINE.split()[:played_words]))
                    agent._m036_cut_played_sec = round(clock.now_s - origin - 0.4, 3)
                    agent._prior_turn_interrupted_snapshot()["value"] = True
                    delivered = getattr(agent, "_on_reply_delivered", None)
                    await delivered(True, hooks["speech_sequence"][0])
            speaking["value"] = False
            speaking["ended_mono"] = agent_mod._monotonic()
            ended.set()
            vad("end_of_speech", speech_duration=speech, silence_duration=0.55)
            marks["speech_end"] = round(clock.now_s - origin, 3)
            if finals:
                await asyncio.sleep(0.8)  # STT final after the pause
                for text in finals:
                    ev = types.SimpleNamespace(transcript=text, is_final=True)
                    phone_recovery.note_transcript_activity(speaking, agent_mod._monotonic())
                    sc.dispatch_transcript(agent, ev)
                    sy.dispatch_transcript(agent, ev, agent_mod._monotonic())
                await asyncio.sleep(0.6)  # end of turn
                context, stopped = await self._turn(hooks, " ".join(finals))
                result.update(stopped=stopped, instruction=str(context.items))
                if not stopped:
                    await agent._on_reply_expected()
            await asyncio.sleep(settle)
            if busy is not None and agent._m036_yield_recovery.active is busy:
                agent._m036_yield_recovery.active = None
            owner = getattr(agent, "_m036_speech_yield", None)
            snap = self.snapshot(agent, client, hooks)
            snap.update(result)
            snap.update(
                marks=marks, says=says, interrupts=list(handle.interrupt_calls),
                installed=owner is not None,
                counters=dict(owner.counters) if owner is not None else None,
                entries=[dict(exit=e["exit"], spoken=e.get("spoken"))
                         for e in getattr(agent, "_m036_yield_entries", [])],
                decision=agent._interrupted_credit_decision[0],
                commits=session.commit_user_turn.call_count,
            )
            return snap
        finally:
            await self.close(hooks)


class TestCoordinatorYield(_YieldCoordinatorCase):
    def test_flag_off_and_master_off_never_install_or_yield(self):
        baseline = self.run_case(OFF)
        self.assertFalse(baseline["installed"])
        self.assertEqual(baseline["interrupts"], [])
        self.assertEqual(self.run_case(MASTER_OFF_ALL_ON), baseline)
        prereq = self.run_case(PREREQ)
        self.assertFalse(prereq["installed"])
        self.assertEqual(prereq["interrupts"], [])
        for profile in (S01_OFF, S02_OFF):
            with self.subTest(profile=profile):
                inert = self.run_case(profile)
                self.assertFalse(inert["installed"])
                self.assertEqual(inert["interrupts"], [])

    def test_sustained_speech_stops_the_line_within_the_threshold(self):
        result = self.run_case(ON, speech=3.0)
        self.assertEqual(result["interrupts"], [False])
        overlap = result["marks"]["yield"] - result["marks"]["speech_start"]
        self.assertGreaterEqual(overlap, 1.2 - 0.06)
        self.assertLessEqual(overlap, 1.2 + 0.1)  # VAD start 0.05 + windows

    def test_yield_then_no_transcript_reasks_once_inside_the_cap(self):
        result = self.run_case(ON, speech=3.0, finals=())
        self.assertEqual(len(result["says"]), 1, result["says"])
        said_at, text = result["says"][0]
        self.assertIn("notice period", text.lower())
        gap = said_at - result["marks"]["speech_end"]
        # S02's recovery contract: action by 4.0 s after the speech end
        # (fresh speech), first output inside the 7.0 s healthy target.
        self.assertGreaterEqual(gap, phone_recovery.QUIET_GRACE_SEC)
        self.assertLessEqual(gap + 0.3, phone_recovery.HEALTHY_TARGET_SEC)
        self.assertEqual(result["entries"][0]["exit"], "fallback_spoken")
        self.assertEqual(result["counters"].get("false_no_words"), 1)
        self.assertEqual(result["keys"], ["k1"])  # nothing credited to k2

    def test_yield_never_speaks_over_a_monologue_past_the_speech_cap(self):
        # Rig 2026-11-29 long_monologue: after a yield the S02 speech cap
        # (60 s) forced a fallback while the candidate was still talking.
        # A real monologue is transcribed (Sarvam emits a final per pause):
        # those words prove a candidate, so the episode exits silently.
        # (Finalize: the earlier version of this test fed NO words at all,
        # which is the noise case below; there a silent exit is dead air.)
        result = self.run_case(ON, speech=phone_recovery.SPEECH_WAIT_CAP_SEC + 6.0, settle=3.0,
                               mid_finals=((20.0, "I led the regional sales team there"),
                                           (45.0, "and we grew the book every quarter")))
        self.assertEqual(result["interrupts"], [False])
        spoken_during = [t for t, _ in result["says"] if t < result["marks"]["speech_end"]]
        self.assertEqual(spoken_during, [])
        self.assertEqual(result["entries"][0]["exit"], "yield_speech_held")
        self.assertIsNone(result["counters"].get("false_no_words"))

    def test_noise_past_the_speech_cap_with_no_words_reasks_after_it_ends(self):
        # Finalize review B1: VAD "speaking" for 66 s (TV, babble, an open
        # line) with no transcript at all. The yield cut the bot; the owed
        # question must still come inside the 7 s target once it stops.
        result = self.run_case(ON, speech=phone_recovery.SPEECH_WAIT_CAP_SEC + 6.0, settle=12.0)
        self.assertEqual(result["interrupts"], [False])
        end = result["marks"]["speech_end"]
        self.assertEqual([t for t, _ in result["says"] if t < end], [])  # never over it
        after = [(t - end, text) for t, text in result["says"] if t >= end]
        self.assertEqual(len(after), 1, result["says"])
        self.assertIn("notice period", after[0][1].lower())
        self.assertGreaterEqual(after[0][0], phone_recovery.QUIET_GRACE_SEC)
        self.assertLessEqual(after[0][0] + 0.3, phone_recovery.HEALTHY_TARGET_SEC)
        self.assertEqual(result["entries"][0]["exit"], "fallback_spoken")
        self.assertEqual(result["counters"].get("false_no_words"), 1)  # a noisy line disables it
        self.assertEqual(result["keys"], ["k1"])

    def test_noise_that_never_stops_reasks_by_the_fault_deadline(self):
        # The same with VAD never ending: no word in 70 s is not a candidate
        # turn. The re-ask comes by the 10 s fault deadline after the cap.
        cap = phone_recovery.SPEECH_WAIT_CAP_SEC
        result = self.run_case(ON, speech=cap + 25.0, settle=2.0)
        self.assertEqual(len(result["says"]), 1, result["says"])
        said = result["says"][0][0] - result["marks"]["yield"]
        self.assertGreaterEqual(said, cap + phone_recovery.HARD_EXIT_SEC - 0.5)
        self.assertLessEqual(said, cap + phone_recovery.HARD_EXIT_SEC + 1.0)
        self.assertEqual(result["entries"][0]["exit"], "fallback_spoken")
        self.assertEqual(result["counters"].get("false_no_words"), 1)

    def test_a_busy_recovery_owner_never_lets_the_line_be_cut(self):
        # Finalize review B6: cut first, discover later that S02 cannot own
        # the re-ask, is dead air. The yield refuses up front.
        result = self.run_case(ON, speech=3.0, settle=2.0, busy_recovery=True)
        self.assertEqual(result["interrupts"], [])
        self.assertEqual(result["entries"], [])
        self.assertEqual(result["counters"].get("refused_recovery_owns"), 1)

    def test_yield_then_real_answer_takes_the_turn_without_a_fallback(self):
        result = self.run_case(ON, speech=3.0, finals=("My notice period is thirty days.",))
        # No recovery fallback: the turn owns the next action (here the plan
        # is complete, so the only fixed line is the closing).
        self.assertFalse([t for _, t in result["says"] if "notice period" in t.lower()])
        self.assertFalse(result["stopped"])
        self.assertEqual(result["keys"], ["k1", "k2"])
        self.assertIn(result["entries"][0]["exit"], {"superseded", "cancelled"})
        self.assertEqual(result["counters"].get("false_no_words"), None)

    def test_yield_then_backchannel_only_is_never_heard_proof(self):
        result = self.run_case(ON, speech=3.0, finals=("Okay okay, yes.",), played_words=9)
        decision = result["decision"]
        self.assertIsNotNone(decision)
        self.assertFalse(decision.ask_delivered)
        self.assertNotEqual(decision.action, "advance")
        self.assertEqual(result["keys"], ["k1"])
        self.assertEqual(result["counters"].get("false_backchannel"), 1)

    async def _held_scenario(self, clock, *, turn_between=False, text="Yes, certainly.",
                             objective=None, sdk_transcript=None):
        speaking = {"value": False}
        agent, session, state, client, hooks = await self.coordinator(
            call_metrics=agent_mod._new_phone_call_metrics(), candidate_speaking=speaking,
            candidate_speech_ended=asyncio.Event(),
        )
        # d7b4b9f8 ON q4 (a yes/no question) unless the case names another.
        state.questions[1] = phone.PhonePlanQuestion(
            "k2", objective if objective is not None else _D7B_Q4, True, None)
        if sdk_transcript is not None:
            session._activity = types.SimpleNamespace(
                _audio_recognition=types.SimpleNamespace(current_transcript=sdk_transcript))
        session.commit_user_turn = MagicMock(return_value=None)
        origin = clock.now_s
        stamps = []
        session.commit_user_turn.side_effect = lambda **kw: stamps.append(
            (round(clock.now_s - origin, 3), kw))
        try:
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, _FIRST)
            await agent._on_reply_expected()
            handle = _Handle()
            hooks["speech_sequence"][0] += 1
            hooks["reply_handle"][0] = handle
            sy.dispatch_speech_created(agent, types.SimpleNamespace(
                speech_handle=handle, source="generate_reply"))
            hooks["speech_first_audio"].set()
            session.agent_state = "speaking"
            # d7b4b9f8 ON: the question plays 252.5-264.1; "Yes, certainly."
            # is finalized at 254.2, two words, so the SDK holds it.
            await asyncio.sleep(1.7)
            sy.dispatch_transcript(agent, types.SimpleNamespace(
                transcript=text, is_final=True), agent_mod._monotonic())
            if turn_between:
                await self.turn(hooks, text)
            await asyncio.sleep(9.9)
            session.agent_state = "listening"
            line_end = round(clock.now_s - origin, 3)
            await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
            await asyncio.sleep(3.0)
            return {"line_end": line_end, "commits": stamps}
        finally:
            await self.close(hooks)

    def test_d7b_held_short_answer_is_committed_after_the_line(self):
        result = self.run_virtual(lambda clock: self._held_scenario(clock), ON)
        self.assertEqual(len(result["commits"]), 1, result)
        at, kwargs = result["commits"][0]
        self.assertAlmostEqual(at - result["line_end"], sy.HELD_RELEASE_SEC, delta=0.05)
        self.assertEqual(kwargs, {"transcript_timeout": sy.HELD_TRANSCRIPT_TIMEOUT_SEC,
                                  "stt_flush_duration": 0.0})
        # Far inside the old 15 s silence before "Are you still there?".
        self.assertLess(at - result["line_end"], 2.0)

    def test_d7b_bare_yes_or_no_over_a_yes_no_question_is_committed(self):
        # Finalize review B2: the same d7b pattern with the commonest short
        # answers. Each one was held for good before (15-17 s, then "Are you
        # still there?").
        for text in ("Yes.", "No.", "Yes, sure.", "Correct.", "Haan ji.", "No, sir."):
            with self.subTest(text=text):
                result = self.run_virtual(
                    lambda clock: self._held_scenario(clock, text=text), ON)
                self.assertEqual(len(result["commits"]), 1, result)
                self.assertLess(result["commits"][0][0] - result["line_end"], 2.0)

    def test_held_acknowledgements_stay_held_like_today(self):
        # A bare yes to an OPEN question would be recorded as its answer by
        # the answer gate ("Yes." -> answered); "okay" / "mm-hmm" answer
        # nothing. Those stay with the SDK and join the next words.
        cases = (("Yes.", _Q2_OPEN), ("Yes, certainly.", _Q2_OPEN), ("Okay.", None),
                 ("Mm-hmm.", None), ("Okay, sure.", _Q2_OPEN))
        for text, objective in cases:
            with self.subTest(text=text, objective=objective):
                result = self.run_virtual(lambda clock: self._held_scenario(
                    clock, text=text, objective=objective), ON)
                self.assertEqual(result["commits"], [])

    def test_held_real_words_are_committed_whatever_the_question(self):
        for text in ("Thirty days.", "Immediately.", "Hello?"):
            with self.subTest(text=text):
                result = self.run_virtual(lambda clock: self._held_scenario(
                    clock, text=text, objective=_Q2_OPEN), ON)
                self.assertEqual(len(result["commits"]), 1, result)

    def test_an_empty_sdk_transcript_is_never_committed(self):
        # Finalize review B5: commit_user_turn on an empty transcript latches
        # the SDK's _user_turn_committed (audio_recognition.py:962).
        result = self.run_virtual(lambda clock: self._held_scenario(clock, sdk_transcript=""), ON)
        self.assertEqual(result["commits"], [])
        result = self.run_virtual(
            lambda clock: self._held_scenario(clock, sdk_transcript="Yes, certainly."), ON)
        self.assertEqual(len(result["commits"]), 1)

    def test_held_release_is_dark_and_skips_a_committed_turn(self):
        for profile in (OFF, PREREQ, MASTER_OFF_ALL_ON):
            with self.subTest(profile=profile):
                result = self.run_virtual(lambda clock: self._held_scenario(clock), profile)
                self.assertEqual(result["commits"], [])
        result = self.run_virtual(lambda clock: self._held_scenario(clock, turn_between=True), ON)
        self.assertEqual(result["commits"], [])

    def test_non_interruptible_line_is_never_yielded(self):
        result = self.run_case(ON, speech=3.0, allow=False, settle=2.0)
        self.assertEqual(result["interrupts"], [])
        self.assertEqual(result["says"], [])


# ═════════════════════════════════════════════════════════════════════════
# Defect 2 (S01): a cut line's played text is capped by its audible duration
# ═════════════════════════════════════════════════════════════════════════

#: d7b4b9f8 ON, q3: the line started 247.609 and was cut 249.328 (1.72 s).
_D7B_LINE = ("No worries at all, thanks for being straight about that. Then let me ask about "
             "the Miles Education role, how much talk time did you average in a day, and "
             "roughly how many calls were you handling?")
_D7B_Q = ("How much talk time did you average in a day, and roughly how many calls were you "
          "handling?")
_D7B_ANSWER = "And e-commerce real estate business also. Hmm hmm"


class TestPlayedDurationBound(unittest.TestCase):
    def test_bound_caps_words_by_audible_seconds(self):
        self.assertEqual(agent_mod._m036_bound_played_text(_D7B_LINE, 1.72),
                         " ".join(_D7B_LINE.split()[:7]))
        self.assertEqual(agent_mod._m036_bound_played_text(_D7B_LINE, None), _D7B_LINE)
        self.assertEqual(agent_mod._m036_bound_played_text(_D7B_LINE, 60.0), _D7B_LINE)
        self.assertEqual(agent_mod._m036_bound_played_text(None, 1.0), None)
        self.assertEqual(agent_mod._m036_bound_played_text("a b c", float("nan")), "a b c")
        self.assertEqual(agent_mod._m036_bound_played_text("a b c", True), "a b c")

    def test_d7b_cut_is_not_question_reached_once_bounded(self):
        kind = agent_mod._classify_cut_line(first_audio=True, authored=_D7B_LINE, played=_D7B_LINE)
        self.assertEqual(kind, agent_mod.CUT_QUESTION_REACHED)  # the defect's mechanism
        bounded = agent_mod._classify_cut_line(
            first_audio=True, authored=_D7B_LINE,
            played=agent_mod._m036_bound_played_text(_D7B_LINE, 1.72))
        self.assertEqual(bounded, agent_mod.CUT_BRIDGE_ONLY)
        # A line that really played long enough still reaches its question.
        reached = agent_mod._classify_cut_line(
            first_audio=True, authored=_D7B_LINE,
            played=agent_mod._m036_bound_played_text(_D7B_LINE, 5.5))
        self.assertEqual(reached, agent_mod.CUT_QUESTION_REACHED)

    def test_played_seconds_come_from_the_item_metrics(self):
        item = types.SimpleNamespace(metrics={"started_speaking_at": 1000.0,
                                              "stopped_speaking_at": 1001.72})
        self.assertAlmostEqual(agent_mod._m036_cut_played_sec(item, True), 1.72)
        self.assertIsNone(agent_mod._m036_cut_played_sec(item, False))
        for metrics in (None, {}, {"started_speaking_at": 2.0, "stopped_speaking_at": 1.0},
                        {"started_speaking_at": "1", "stopped_speaking_at": 2.0}):
            self.assertIsNone(agent_mod._m036_cut_played_sec(
                types.SimpleNamespace(metrics=metrics), True))


class TestD7bCoordinator(_VirtualCoordinatorTest):
    async def _scenario(self, clock, *, played_sec):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            state.questions[1] = phone.PhonePlanQuestion("k2", _D7B_Q, True, None)
            hooks["assistant_delivery_complete"].set()
            await self.turn(hooks, _FIRST)
            await asyncio.sleep(.01)
            hooks["assistant_delivery_complete"].clear()
            hooks["reply_started"].set()
            hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
            hooks["speech_sequence"][0] = agent._advance_reply["seq"]
            agent._prior_turn_interrupted_snapshot()["value"] = True
            hooks["speech_first_audio"].set()
            # The simulator's SDK forwarded the WHOLE line as the cut text.
            hooks["latest_assistant"][0] = phone.INTERRUPTED_QUESTION_PREFIX + _D7B_LINE
            agent._spoken_source_parts = [_D7B_LINE]
            if played_sec is not None:
                agent._m036_cut_played_sec = played_sec
            await self.turn(hooks, _D7B_ANSWER)
            await asyncio.sleep(1)
            return {"decision": agent._interrupted_credit_decision[0],
                    "keys": list(client.committed_keys)}
        finally:
            await self.close(hooks)

    def run_case(self, profile, played_sec):
        return self.run_virtual(lambda clock: self._scenario(clock, played_sec=played_sec), profile)

    S01_ON = {**_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}

    def test_d7b_unheard_q3_is_asked_again_not_advanced(self):
        result = self.run_case(self.S01_ON, 1.72)
        self.assertFalse(result["decision"].ask_delivered)
        self.assertEqual(result["decision"].action, "reask")
        self.assertEqual(result["keys"], ["k1"])

    def test_without_duration_evidence_the_inherited_credit_stands(self):
        # Documents the defect: forwarded text alone reads as heard and advances.
        result = self.run_case(self.S01_ON, None)
        self.assertTrue(result["decision"].ask_delivered)
        self.assertEqual(result["decision"].action, "advance")

    def test_s01_off_ignores_the_duration(self):
        s01_off = {**_BASE, "PHONE_M036_BUNDLE": "on", "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}
        self.assertEqual(self.run_case(s01_off, 1.72)["decision"], None)


# ═════════════════════════════════════════════════════════════════════════
# Wiring: production hooks forward to the owner exactly like S04
# ═════════════════════════════════════════════════════════════════════════

class TestWiring(unittest.TestCase):
    def test_session_hooks_dispatch_after_s04(self):
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        for s04, lane_b in (
            ("phone_stale_cancel.dispatch_vad(_m036_stale_agent(), event_type, event, _monotonic())",
             "phone_speech_yield.dispatch_vad(_m036_stale_agent(), event_type, event, _monotonic())"),
            ("phone_stale_cancel.dispatch_speech_created(_m036_stale_agent(), event)",
             "phone_speech_yield.dispatch_speech_created(_m036_stale_agent(), event)"),
            ("phone_stale_cancel.dispatch_transcript(_m036_stale_agent(), event)",
             "phone_speech_yield.dispatch_transcript(_m036_stale_agent(), event, _monotonic())"),
        ):
            self.assertEqual(source.count(lane_b), 1, lane_b)
            self.assertLess(source.index(s04), source.index(lane_b))

    def test_rig_forwards_the_same_hooks_as_production(self):
        rig = (_VL / "tools" / "m036_live_providers.py").read_text(encoding="utf-8")
        for call in ("phone_recovery.note_vad_event(", "phone_stale_cancel.dispatch_vad(",
                     "phone_speech_yield.dispatch_vad(", "phone_recovery.note_transcript_activity(",
                     "phone_stale_cancel.dispatch_transcript(", "phone_speech_yield.dispatch_transcript(",
                     "phone_stale_cancel.dispatch_speech_created(",
                     "phone_speech_yield.dispatch_speech_created(", "_m036_cut_played_sec("):
            self.assertIn(call, rig)

    def test_dispatch_is_inert_without_an_owner(self):
        agent = types.SimpleNamespace()
        sy.dispatch_vad(agent, "start_of_speech", object(), 1.0)
        sy.dispatch_transcript(agent, types.SimpleNamespace(transcript="x", is_final=True), 1.0)
        sy.dispatch_speech_created(agent, types.SimpleNamespace(speech_handle=object()))
        self.assertEqual(vars(agent), {})

    def test_module_is_pure_stdlib(self):
        tree = ast.parse((_VL / "phone_speech_yield.py").read_text(encoding="utf-8"))
        imported = {alias.name.split(".")[0] for node in ast.walk(tree)
                    if isinstance(node, ast.Import) for alias in node.names}
        imported |= {node.module.split(".")[0] for node in ast.walk(tree)
                     if isinstance(node, ast.ImportFrom) and node.module}
        self.assertLessEqual(imported, {"__future__", "asyncio", "inspect", "os", "typing",
                                        "phone_m036_bundle", "phone_stale_cancel"})
        calls = {node.func.attr for node in ast.walk(tree)
                 if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)}
        self.assertNotIn("say", calls)  # the module never speaks
        self.assertNotIn("generate_reply", calls)


if __name__ == "__main__":
    unittest.main()
