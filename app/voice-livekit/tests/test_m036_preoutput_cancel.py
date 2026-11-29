"""M036 S04: exact-handle stale-reply cancellation before any output.

Two layers, synthetic data only (no candidate words, no provider calls):

* ``StaleReplyCanceller`` unit cases on a fake clock: every eligibility rule,
  refusal, cap, ownership hand-off and teardown has a named outcome.
* The REAL native coordinator on S12's virtual clock. The SDK is modelled only
  where the coordinator cannot see it, from the 1.6.4 source: a VAD start,
  inference and end, the STT final (Sarvam's legacy stream emits finals only:
  no interim event is fabricated), the end-of-turn commit about 0.8 s later
  that interrupts the current speech (``_user_turn_completed_task``), and the
  reply's first TTS frame.

Every ON assertion is paired with the inherited behaviour, and master OFF with
every child ON, or any prerequisite OFF, must equal the baseline exactly.
"""

from __future__ import annotations

import ast
import asyncio
import json
import os
import re
import sys
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from tests.test_event_replay_harness import (
    _ANSWER_2, _CONFLICT_ANSWER, _RECONCILE, _ReplayHarness,
)
from tests.test_m036_timing_bank import _FIRST, _Q2, _VirtualCoordinatorTest
from tests.test_phone_gate import _FakeSpeech

import agent as agent_mod
import phone_m036_bundle
import observability
import phone
import phone_recovery
import phone_stale_cancel as sc

_VL = Path(__file__).resolve().parents[1]
_REPO = _VL.parents[1]

_NAMES = ("PHONE_M036_BUNDLE", "PHONE_INTERRUPTED_CREDIT_GUARD",
          "PHONE_WATCHDOG_SPEECH_PAUSE", "PHONE_STALE_REPLY_CANCEL")


#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment.
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}


def _profile(master, s01, s02, s04):
    return {**_M036_BASE, **dict(zip(_NAMES, ("on" if v else "off" for v in (master, s01, s02, s04))))}


OFF = _profile(False, False, False, False)
MASTER_OFF_ALL_ON = _profile(False, True, True, True)
PREREQ = _profile(True, True, True, False)       # S01 + S02 on, S04 off
ON = _profile(True, True, True, True)
S01_OFF = _profile(True, False, True, True)
S02_OFF = _profile(True, True, False, True)

#: A continuation with content words (five), as one legacy-stream final.
_CONT = "and I also led the regional rollout."
#: Two finals of one resumption that only together reach three content words.
_CONT_A = "and the"
_CONT_B = "rollout too."
_CORRECTION = "Sorry, correction, seven years including my first role."


class _Handle(_FakeSpeech):
    """A SpeechHandle shape: interruptible flag, done() after interruption."""

    def __init__(self, *, allow=True, drain=0.0):
        super().__init__()
        self.allow_interruptions = allow
        self.drain = drain
        self._done = False

    def interrupt(self, *, force=False):
        if not force and not self.allow_interruptions:
            raise RuntimeError("This generation handle does not allow interruptions")
        super().interrupt(force=force)
        asyncio.get_running_loop().call_later(self.drain, self._finish)
        return self

    def _finish(self):
        self._done = True

    def done(self):
        return self._done


# ═════════════════════════════════════════════════════════════════════════
# Unit layer
# ═════════════════════════════════════════════════════════════════════════

class _Rig:
    """One canceller with injectable state (no coordinator)."""

    def __init__(self, *, flags=True, blocked=None, output=False, previous=""):
        self.now = 100.0
        self.generation = 1
        self.handle = None
        self.output = output
        self.blocked = blocked
        self.previous = previous
        self.flags = flags
        self.logged = []
        self.recovery = phone_recovery.RecoveryController(
            enabled=True, clock=lambda: self.now, log=MagicMock())
        self.rearmed = []
        self.deadlines = []
        self.speech = None
        self.c = sc.StaleReplyCanceller(
            clock=lambda: self.now, log=lambda level, **f: self.logged.append((level, f)),
            recovery=self.recovery,
            current_generation=lambda: self.generation,
            current_handle=lambda: self.handle,
            output_started=lambda: self.output,
            blocked=lambda: self.blocked,
            previous_answer=lambda: self.previous,
            flags_on=lambda: self.flags,
            on_cancelled=lambda generation, deadline: (
                self.rearmed.append(generation), self.deadlines.append(deadline)),
            stream_speech=lambda: self.speech,
        )

    def arm(self, handle=None, *, exchange=1, source="generate_reply"):
        self.c.on_armed(self.generation, rearm=False, exchange=exchange, revision=1)
        self.handle = handle if handle is not None else _FakeHandle()
        self.c.on_speech_created(types.SimpleNamespace(speech_handle=self.handle, source=source))
        return self.handle

    def resume(self, sustained=1.0, *, end=True):
        self.c.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), self.now)
        self.c.on_vad("inference_done",
                      types.SimpleNamespace(speaking=True, speech_duration=sustained), self.now)
        if end:
            self.c.on_vad("end_of_speech", types.SimpleNamespace(speech_duration=sustained),
                          self.now)

    def final(self, text):
        self.c.on_transcript(text, is_final=True)


class _FakeHandle:
    def __init__(self, allow=True, raises=False):
        self.allow_interruptions = allow
        self.interrupted = False
        self.calls = []
        self.raises = raises

    def interrupt(self, *, force=False):
        self.calls.append(force)
        if self.raises:
            raise RuntimeError("refused")
        self.interrupted = True
        return self

    def done(self):
        return False

    async def wait_for_playout(self):
        return None


class TestPredicate(unittest.TestCase):
    def test_sustained_threshold_plus_minus_one_ms(self):
        for sustained, fired in ((0.799, False), (0.800, True), (0.801, True)):
            with self.subTest(sustained=sustained):
                rig = _Rig()
                handle = rig.arm()
                rig.resume(sustained)
                rig.final(_CONT)
                self.assertEqual(handle.calls, [False] if fired else [])
                self.assertEqual(rig.c.counters.get("cancelled", 0), int(fired))
                if not fired:
                    self.assertEqual(rig.c.counters.get("abandoned_early_end"), 1)

    def test_three_new_content_words_needed_and_backchannels_never_count(self):
        cases = {
            "and also": False,                       # two content words
            "and also the": True,                     # three
            "Yes yes yes": False,                     # stacked backchannel
            "Hmm hmm hmm.": False,
            "Correct. Yeah. Yeah": False,
            "Uh, um, uh.": False,
            "Yes I am": False,                        # short real yes/no answer
            "No, not really": False,
            "Okay sure, haan ji": False,
        }
        for text, fired in cases.items():
            with self.subTest(text=text):
                rig = _Rig()
                handle = rig.arm()
                rig.resume()
                rig.final(text)
                self.assertEqual(bool(handle.calls), fired)

    def test_no_new_words_recycled_previous_answer_and_cough(self):
        rig = _Rig(previous=_FIRST)
        handle = rig.arm()
        rig.resume(2.0)          # a cough / noise: VAD only, no transcript
        self.assertEqual(handle.calls, [])
        rig.final(_FIRST)        # a late duplicate of the previous answer
        self.assertEqual(handle.calls, [])
        self.assertEqual(rig.c.counters["recycled_words_ignored"], 1)

    def test_words_accumulate_across_split_finals_of_one_resumption(self):
        rig = _Rig()
        handle = rig.arm()
        rig.resume()
        rig.final(_CONT_A)
        self.assertEqual(handle.calls, [])
        rig.c.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), rig.now)
        rig.final(_CONT_B)
        self.assertEqual(handle.calls, [False])

    def test_vad_start_before_arm_is_not_fresh(self):
        rig = _Rig()
        rig.c.on_vad("start_of_speech", types.SimpleNamespace(speech_duration=0.05), rig.now)
        handle = rig.arm()
        rig.c.on_vad("end_of_speech", types.SimpleNamespace(speech_duration=1.5), rig.now)
        rig.final(_CONT)
        self.assertEqual(handle.calls, [])
        self.assertNotIn("candidate_held", rig.c.counters)

    def test_only_generated_interruptible_handles(self):
        for kind in ("say", "non_interruptible", "refuses", "no_interrupt"):
            with self.subTest(kind=kind):
                rig = _Rig()
                if kind == "say":
                    handle = rig.arm(source="say")
                elif kind == "non_interruptible":
                    handle = rig.arm(_FakeHandle(allow=False))
                elif kind == "refuses":
                    handle = rig.arm(_FakeHandle(raises=True))
                else:
                    handle = rig.arm(types.SimpleNamespace(allow_interruptions=True))
                rig.resume()
                rig.final(_CONT)
                self.assertNotIn("cancelled", rig.c.counters)
                self.assertEqual(rig.recovery.cancels, {})
                if kind == "refuses":
                    self.assertEqual(rig.c.counters["abandoned_interrupt_refused"], 1)
                    self.assertFalse(handle.interrupted)

    def test_released_frame_output_and_exact_handle_rechecks(self):
        for case in ("frame", "output", "handle_changed", "stale_generation", "flags"):
            with self.subTest(case=case):
                rig = _Rig()
                handle = rig.arm()
                rig.resume()
                if case == "frame":
                    self.assertFalse(rig.c.on_first_frame(rig.generation))
                elif case == "output":
                    rig.output = True
                elif case == "handle_changed":
                    rig.handle = _FakeHandle()
                elif case == "stale_generation":
                    rig.generation += 1
                else:
                    rig.flags = False
                rig.final(_CONT)
                self.assertEqual(handle.calls, [])
                self.assertNotIn("cancelled", rig.c.counters)

    def test_protected_lines_are_never_cancelled(self):
        for reason in ("gate", "protected_phase", "closing", "qna", "callback",
                       "withdrawal", "end_requested", "no_continuation_target"):
            with self.subTest(reason=reason):
                rig = _Rig(blocked=reason)
                handle = rig.arm()
                rig.resume()
                rig.final(_CONT)
                self.assertEqual(handle.calls, [])
                self.assertEqual(rig.c.counters[f"abandoned_{reason}"], 1)

    def test_same_tick_both_orders_frame_versus_words(self):
        # Frame first in the tick: released, no cancellation (SDK rules own it).
        rig = _Rig()
        handle = rig.arm()
        rig.resume()
        self.assertFalse(rig.c.on_first_frame(1))
        rig.final(_CONT)
        self.assertEqual(handle.calls, [])
        # Words first in the tick: cancelled; the frame is then rejected.
        rig = _Rig()
        handle = rig.arm()
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(handle.calls, [False])
        self.assertTrue(rig.c.frame_vetoed(1))
        self.assertTrue(rig.c.on_first_frame(1))
        self.assertEqual(rig.c.counters["late_frame_rejected"], 1)

    def test_two_cancels_per_exchange_shared_with_recovery_then_cap(self):
        # The shared budget is two; S04 never spends the last slot (S02's
        # reserve for a later stalled or empty reply of the same exchange).
        rig = _Rig()
        handle = rig.arm(exchange=1)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(handle.calls, [False])
        self.assertEqual(rig.recovery.cancels[1], 1)
        rig.generation += 1
        second = rig.arm(exchange=1)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(second.calls, [])
        self.assertEqual(rig.c.counters["reserve_kept"], 1)
        self.assertEqual(rig.c.counters["abandoned_recovery_reserve"], 1)
        self.assertEqual(rig.recovery.cancels[1], 1)     # the reserve is intact
        # S02 already spent one here: S04 keeps the remaining one for it too.
        rig.recovery.cancels[3] = 1
        rig.generation += 1
        held = rig.arm(exchange=3)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(held.calls, [])
        self.assertEqual(rig.c.counters["reserve_kept"], 2)
        # At the cap itself nothing is cancelled either.
        rig.recovery.cancels[4] = 2
        rig.generation += 1
        third = rig.arm(exchange=4)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(third.calls, [])
        self.assertEqual(rig.c.counters["cap_reached"], 1)
        self.assertEqual(rig.recovery.cancels[4], 2)
        # A new logical exchange has its own budget.
        rig.generation += 1
        fresh = rig.arm(exchange=2)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(fresh.calls, [False])

    def test_active_recovery_episode_owns_the_exchange(self):
        rig = _Rig()
        handle = rig.arm()
        token = rig.recovery.arm(1, rearm=False)
        rig.recovery.fire(token, generation=1, exchange=1, revision=1,
                          snapshot={"fallback": "Q?"}, cause="no_first_audio")
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(handle.calls, [])
        self.assertEqual(rig.c.counters["abandoned_recovery_owns"], 1)

    def test_superseded_record_is_consumed_once_by_exact_handle(self):
        rig = _Rig()
        handle = rig.arm()
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(rig.rearmed, [1])
        self.assertIsNone(rig.c.take_superseded(_FakeHandle()))
        record = rig.c.take_superseded(handle)
        self.assertEqual(record.cancel_reason, sc.SUPERSEDED)
        self.assertIsNone(rig.c.take_superseded(handle))
        # Rearm (coalesced fragment) keeps the record; a new generation replaces it.
        rig.c.on_armed(1, rearm=True, exchange=1, revision=2)
        self.assertIs(rig.c.reply, record)

    def test_retired_leg_rejects_every_late_event(self):
        rig = _Rig()
        handle = rig.arm()
        rig.resume(end=False)
        self.assertEqual(rig.c.retire(), [])
        rig.c.on_vad("end_of_speech", types.SimpleNamespace(speech_duration=1.0), rig.now)
        rig.final(_CONT)
        rig.c.on_speech_created(types.SimpleNamespace(speech_handle=handle, source="generate_reply"))
        rig.c.on_armed(2, rearm=False, exchange=1, revision=1)
        self.assertEqual(handle.calls, [])
        self.assertIsNone(rig.c.take_superseded(handle))
        self.assertGreaterEqual(rig.c.counters["stale_event_rejected"], 4)
        self.assertFalse(rig.c.on_first_frame(1))

    def test_interim_transcripts_never_count_only_finals_cancel(self):
        rig = _Rig()
        handle = rig.arm()
        rig.resume()
        for _ in range(3):                      # unstable interims, many words
            rig.c.on_transcript(_CONT, is_final=False)
        self.assertEqual(handle.calls, [])
        self.assertEqual(rig.c.counters["interim_ignored"], 3)
        self.assertEqual(rig.c.candidate.words, 0)
        rig.final("Yes.")                        # the final settles on a yes
        self.assertEqual(handle.calls, [])
        rig.final(_CONT)
        self.assertEqual(handle.calls, [False])

    def test_restarted_deadline_is_due_four_seconds_after_the_resumption_end(self):
        rig = _Rig()
        rig.arm()
        rig.resume()                             # VAD end at 100.0
        rig.now = 100.87                         # the final lands 0.87 s later
        rig.final(_CONT)
        self.assertEqual(rig.rearmed, [1])
        self.assertAlmostEqual(rig.deadlines[0], 4.0 - 0.87, places=6)
        # Floored at the quiet grace; None (full deadline) while still speaking.
        ended = types.SimpleNamespace(ended=True, ended_mono=100.0)
        self.assertEqual(sc.restart_deadline_sec(ended, 103.5), sc.QUIET_GRACE_SEC)
        self.assertEqual(sc.restart_deadline_sec(ended, 100.0), sc.ACTION_BUDGET_SEC)
        speaking = types.SimpleNamespace(ended=False, ended_mono=None)
        self.assertIsNone(sc.restart_deadline_sec(speaking, 101.0))
        rig2 = _Rig()
        rig2.arm()
        rig2.resume(end=False)                   # words while still speaking
        rig2.final(_CONT)
        self.assertEqual(rig2.deadlines, [None])

    def test_veto_matches_the_exact_cancelled_stream_not_the_generation(self):
        rig = _Rig()
        handle = rig.arm()
        rig.resume()
        rig.final(_CONT)
        say_line = _FakeHandle()                  # a say() under the same generation
        rig.speech = say_line
        self.assertFalse(rig.c.frame_vetoed(1))
        self.assertFalse(rig.c.on_first_frame(1))
        rig.speech = handle                       # the cancelled reply's own stream
        self.assertTrue(rig.c.frame_vetoed(1))
        self.assertTrue(rig.c.on_first_frame(1))
        rig.speech = None                         # no SDK context: generation decides
        self.assertTrue(rig.c.frame_vetoed(1))
        self.assertFalse(rig.c.frame_vetoed(2))
        self.assertIsNone(agent_mod._m036_sdk_stream_speech())  # bare python: no SDK


class TestRecoveryHandOff(unittest.IsolatedAsyncioTestCase):
    async def test_s02_adopts_the_cancelled_handle_without_recancel_or_recount(self):
        rig = _Rig()

        class Draining(_FakeHandle):
            def __init__(self):
                super().__init__()
                self.release = asyncio.Event()

            async def wait_for_playout(self):
                await self.release.wait()

        handle = rig.arm(Draining())
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(rig.recovery.cancels, {1: 1})
        token = rig.recovery.arm(1, rearm=True)
        episode = rig.recovery.fire(token, generation=1, exchange=1, revision=1,
                                    snapshot={"fallback": "Q?", "phase": "screening"},
                                    cause="no_first_audio")
        rig.c.adopt_into(episode, handle)
        self.assertIn(id(handle), episode.cancelled)
        self.assertIsNotNone(episode.drain_task)
        self.assertTrue(await rig.recovery._cancel_handle(episode, handle))
        self.assertEqual(handle.calls, [False])        # never re-interrupted
        self.assertEqual(rig.recovery.cancels, {1: 1})  # never re-counted
        self.assertTrue(rig.c.frame_vetoed(1))
        rig.c.release_for_fallback(1)
        self.assertFalse(rig.c.frame_vetoed(1))
        handle.release.set()
        await asyncio.sleep(0)
        rig.recovery.fail(episode, "superseded")
        self.assertEqual(rig.c.counters["ownership_transferred"], 1)

    async def test_failed_drain_is_a_named_recovery_exit(self):
        rig = _Rig()

        class Failing(_FakeHandle):
            async def wait_for_playout(self):
                raise RuntimeError("synthetic drain failure")

        handle = rig.arm(Failing())
        rig.resume()
        rig.final(_CONT)
        token = rig.recovery.arm(1, rearm=True)
        episode = rig.recovery.fire(token, generation=1, exchange=1, revision=1,
                                    snapshot={"fallback": "Q?", "phase": "screening"},
                                    cause="no_first_audio")
        rig.c.adopt_into(episode, handle)
        state = {"value": False}
        result = await rig.recovery.prepare(
            episode, current_handle=lambda: handle, is_current=lambda: True,
            speech_state=state, speech_ended=asyncio.Event(),
            live_snapshot=lambda: {"fallback": "Q?", "phase": "screening"},
            first_output=asyncio.Event(),
        )
        self.assertIsNone(result)
        self.assertEqual(rig.recovery.exits, ["drain_failed"])
        self.assertEqual(handle.calls, [False])

    async def test_deadline_restart_task_is_retired_with_the_leg(self):
        started = asyncio.Event()

        async def rearm(_generation, _deadline):
            started.set()
            await asyncio.Event().wait()

        rig = _Rig()
        rig.c._on_cancelled = rearm
        rig.arm()
        rig.resume()
        rig.final(_CONT)
        await started.wait()
        tasks = rig.c.retire()
        self.assertEqual(len(tasks), 1)
        await asyncio.gather(*tasks, return_exceptions=True)
        self.assertTrue(all(t.done() for t in tasks))


class TestFlags(unittest.TestCase):
    def test_literal_reads_need_master_and_child_trimmed_on(self):
        for master in (None, "", "off", "false", "ON", " on ", "yes"):
            for child in (None, "", "off", "true", " On", "on"):
                env = {}
                if master is not None:
                    env["PHONE_M036_BUNDLE"] = master
                if child is not None:
                    env["PHONE_STALE_REPLY_CANCEL"] = child
                with self.subTest(master=master, child=child), patch.dict(os.environ, env, clear=False):
                    for name in ("PHONE_M036_BUNDLE", "PHONE_STALE_REPLY_CANCEL"):
                        if name not in env:
                            os.environ.pop(name, None)
                    expected = (
                        (master or "").strip().lower() == "on"
                        and (child or "").strip().lower() == "on"
                    )
                    self.assertEqual(sc.stale_reply_cancel_enabled(), expected)

    def test_inert_reasons_name_the_missing_prerequisite(self):
        self.assertEqual(sc.inert_reason(credit_guard=False, recovery=True, router_active=True),
                         "requires_credit_guard")
        self.assertEqual(sc.inert_reason(credit_guard=True, recovery=False, router_active=True),
                         "requires_recovery_owner")
        self.assertEqual(sc.inert_reason(credit_guard=True, recovery=True, router_active=False),
                         "requires_continuation_router")
        self.assertIsNone(sc.inert_reason(credit_guard=True, recovery=True, router_active=True))

    def test_thresholds_equal_the_phone_interruption_defaults(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PHONE_MIN_INTERRUPTION_WORDS", None)
            os.environ.pop("PHONE_MIN_INTERRUPTION_DURATION_SEC", None)
            self.assertEqual(sc.MIN_NEW_WORDS, phone.phone_min_interruption_words())
            self.assertEqual(sc.MIN_SUSTAINED_SEC, phone.phone_min_interruption_duration_sec())
        self.assertEqual(sc.MAX_PRE_OUTPUT_CANCELS, phone_recovery.MAX_PRE_OUTPUT_CANCELS)
        self.assertEqual(sc.ACTION_BUDGET_SEC, phone_recovery.ACTION_BUDGET_SEC)
        self.assertEqual(sc.QUIET_GRACE_SEC, phone_recovery.QUIET_GRACE_SEC)
        self.assertEqual(sc.RECOVERY_RESERVE, 1)


class TestLoggerAllowlist(unittest.TestCase):
    def test_every_emitted_field_survives_the_allowlist(self):
        lines: list[str] = []
        logger = observability.StructuredLogger("agent", writer=lines.append)
        rig = _Rig(previous=_FIRST)
        sent = []

        def log(level, **fields):
            sent.append(fields)
            getattr(logger, level)("unknown_event", **fields)
        rig.c._log = log
        handle = rig.arm()
        rig.resume(0.5)                                  # early end
        rig.resume()
        rig.final(_CONT)                                 # cancelled
        rig.c.on_first_frame(1)                          # late frame
        rig.c.take_superseded(handle)
        rig.recovery.cancels[1] = 2
        rig.generation += 1
        rig.arm()
        rig.resume()
        rig.final(_CONT)                                 # cap
        rig.c._emit("x", reason="not_listed")
        self.assertTrue(sent)
        self.assertEqual(len(lines), len(sent))
        for fields, line in zip(sent, lines):
            payload = json.loads(line)
            for key, value in fields.items():
                self.assertEqual(payload[key], value, key)
                if isinstance(value, str):
                    self.assertRegex(value, r"^[a-z0-9_]{1,64}$")
        self.assertEqual(sent[-1]["rejection_reason"], "unlisted")
        text = "".join(lines)
        for words in (_FIRST, _CONT, "rollout"):
            self.assertNotIn(words, text)


# ═════════════════════════════════════════════════════════════════════════
# Coordinator layer (virtual clock)
# ═════════════════════════════════════════════════════════════════════════

_FINAL_LAG = 0.87    # legacy Sarvam stream: final ~0.87 s after the speech ends
_EOU_LAG = 0.8       # open-answer end-of-turn delay after that final


class _Schedule:
    def __init__(self, *, resume, speech=1.0, frame=None, finals=(_CONT,), final_gap=0.4,
                 handle=None, eou_lag=_EOU_LAG, segments=1, handle_drain=0.0, interims=()):
        self.interims = interims
        self.resume = resume
        self.speech = speech
        self.frame = frame
        self.finals = finals
        self.final_gap = final_gap
        self.handle = handle
        self.eou_lag = eou_lag
        self.segments = segments
        self.handle_drain = handle_drain


class _CoordinatorCase(_VirtualCoordinatorTest):
    def run_schedule(self, profile, schedule):
        return self.run_virtual(lambda clock: self._scenario(clock, schedule), profile)

    async def _turn(self, hooks, text):
        context = types.SimpleNamespace(items=[])
        stopped = False
        try:
            await hooks["on_native_turn"](text, types.SimpleNamespace(text_content=text), context)
        except sys.modules["livekit.agents"].StopResponse:
            stopped = True
        return context, stopped

    async def _scenario(self, clock, sch, *, rounds=1, tail=None, settle=1.0):
        speaking = {"value": False}
        self._vad_end_abs = None
        ended = asyncio.Event()
        agent, session, state, client, hooks = await self.coordinator(
            call_metrics=agent_mod._new_phone_call_metrics(),
            candidate_speaking=speaking, candidate_speech_ended=ended,
        )
        says = []
        original_say = session.say
        origin = clock.now_s

        def say(text, **kwargs):
            says.append(round(clock.now_s - origin, 3))
            asyncio.get_running_loop().call_later(0.3, hooks["speech_first_audio"].set)
            return original_say(text, **kwargs)
        session.say = say
        per_round = []
        try:
            # Q1 played in full before the candidate answered it.
            hooks["assistant_delivery_complete"].set()
            await self._turn(hooks, _FIRST)
            await agent._on_reply_expected()
            for _ in range(rounds):
                per_round.append(await self._round(clock, sch, agent, hooks, speaking, ended))
                if per_round[-1]["stopped"] is not False:
                    break
            if tail is not None:
                # The next reply of the exchange is generated but never plays:
                # "stall" releases no TTS frame; "empty" is a guard-rejected
                # (empty) generation whose handle completes without audio.
                stuck = _Handle()
                hooks["speech_sequence"][0] += 1
                hooks["reply_handle"][0] = stuck
                sc.dispatch_speech_created(agent, types.SimpleNamespace(
                    speech_handle=stuck, source="generate_reply"))
                hooks["reply_started"].set()
                if tail == "empty":
                    stuck._finish()
                    agent._on_generation_empty("guard_rejected")
            await asyncio.sleep(settle)
            canceller = getattr(agent, "_m036_stale_cancel", None)
            snap = self.snapshot(agent, client, hooks)
            snap.update(per_round[0])
            snap.update(
                rounds=per_round,
                says=says,
                last_vad_end=(None if self._vad_end_abs is None
                              else round(self._vad_end_abs - origin, 3)),
                exchange=dict(agent._exchange_state),
                counters=dict(canceller.counters) if canceller is not None else None,
            )
            return snap
        finally:
            await self.close(hooks)

    async def _round(self, clock, sch, agent, hooks, speaking, ended):
        events = []
        result = {"stopped": None, "instruction": None}
        generation = agent._expected_reply_generation_snapshot()
        handle = sch.handle if sch.handle is not None else _Handle(drain=sch.handle_drain)
        # speech_created for the generated reply
        hooks["speech_sequence"][0] += 1
        hooks["reply_handle"][0] = handle
        sc.dispatch_speech_created(agent, types.SimpleNamespace(
            speech_handle=handle, source="generate_reply"))
        hooks["reply_started"].set()
        start = clock.now_s
        stale = {"released": None, "cut": None}

        def t():
            return round(clock.now_s - start, 3)

        def vad(kind, **fields):
            event = types.SimpleNamespace(**fields)
            phone_recovery.note_vad_event(speaking, kind, event, agent_mod._monotonic())
            sc.dispatch_vad(agent, kind, event, agent_mod._monotonic())

        async def candidate():
            await asyncio.sleep(sch.resume)
            for segment in range(sch.segments):
                interims = list(sch.interims)
                events.append(("vad_start", t()))
                speaking["value"] = True
                vad("start_of_speech", speech_duration=0.05)
                elapsed = 0.0
                while elapsed < sch.speech - 1e-9:
                    step = min(0.1, sch.speech - elapsed)
                    await asyncio.sleep(step)
                    elapsed = round(elapsed + step, 6)
                    vad("inference_done", speaking=True, speech_duration=elapsed,
                        silence_duration=0.0)
                    if interims and elapsed >= 0.9:
                        # A hypothetical interim while speaking (the 1.6.4
                        # Sarvam stream emits none): it must never cancel.
                        events.append(("interim", t()))
                        sc.dispatch_transcript(agent, types.SimpleNamespace(
                            transcript=interims.pop(0), is_final=False))
                speaking["value"] = False
                speaking["ended_mono"] = agent_mod._monotonic()
                ended.set()
                vad("end_of_speech", speech_duration=sch.speech, silence_duration=0.25)
                events.append(("vad_end", t()))
                self._vad_end_abs = clock.now_s
                if segment + 1 < sch.segments:
                    await asyncio.sleep(0.3)
            await asyncio.sleep(_FINAL_LAG)
            for index, text in enumerate(sch.finals):
                if index:
                    await asyncio.sleep(sch.final_gap)
                events.append(("final", t()))
                phone_recovery.note_transcript_activity(speaking, agent_mod._monotonic())
                sc.dispatch_transcript(agent, types.SimpleNamespace(
                    transcript=text, is_final=True))
            await asyncio.sleep(sch.eou_lag)
            # SDK end of turn: the current speech is interrupted before the
            # hook runs (agent_activity._user_turn_completed_task).
            events.append(("eou", t()))
            if not handle.done() and not handle.interrupted:
                if not handle.allow_interruptions:
                    # 1.6.4 skips the reply to a turn it cannot interrupt for.
                    return
                handle.interrupt()
                stale["cut"] = t()
            context, stopped = await self._turn(hooks, " ".join(sch.finals))
            result["stopped"] = stopped
            result["instruction"] = str(context.items)
            if not stopped:
                await agent._on_reply_expected()

        async def frame():
            if sch.frame is None:
                return
            await asyncio.sleep(sch.frame)
            if handle.done() or (handle.interrupted and stale["cut"] is not None):
                return  # the generation was cancelled: nothing to synthesize
            # What the AGENT releases decides: its first-frame hook sets the
            # first-audio event only for a frame it lets out (a vetoed frame
            # of a cancelled reply returns before that), and the phone
            # tts_node seam asks the same veto after this callback.
            first_audio = hooks["speech_first_audio"]
            already = first_audio.is_set()
            agent._on_tts_first_frame(generation, clock.monotonic(), clock.wall())
            veto = getattr(agent, "_m036_frame_veto", None)
            released = (first_audio.is_set() and not already) and not (
                callable(veto) and veto(generation))
            events.append(("frame" if released else "frame_vetoed", t()))
            if released:
                stale["released"] = t()

        await asyncio.gather(candidate(), frame())
        # Stale audio = a released frame of this reply until the line is cut:
        # the SDK's end-of-turn cut, or (when S04 already interrupted the
        # handle and so no cut happens) the end of turn itself.
        eou = next((at for kind, at in events if kind == "eou"), None)
        stop = stale["cut"] if stale["cut"] is not None else eou
        talk_over = (
            round(stop - stale["released"], 3)
            if stale["released"] is not None and stop is not None
            and stop > stale["released"] else 0.0
        )
        return {
            "events": events,
            "interrupt_calls": list(handle.interrupt_calls),
            "stale_audio_sec": talk_over,
            "stopped": result["stopped"],
            "instruction": result["instruction"],
            "first_audio_after": hooks["speech_first_audio"].is_set(),
            "exchange_id": agent._exchange_state["id"],
        }


def _strip(snapshot):
    """The fields every profile must agree on when S04 does not act."""
    return {k: v for k, v in snapshot.items() if k != "counters"}


class TestS04Coordinator(_CoordinatorCase):
    def test_resumption_bank_fires_only_when_words_precede_the_frame(self):
        # Reply first frame 2.6 s after arm. Resumption speech 1.0 s; its final
        # lands 0.87 s after it ends. Only the 0.3 s resumption's final (2.17 s)
        # precedes the frame; the others are left to the SDK unchanged.
        for resume, fires in ((0.3, True), (0.8, False), (1.5, False), (2.5, False)):
            with self.subTest(resume=resume):
                schedule = _Schedule(resume=resume, frame=2.6, handle_drain=1.0)
                base = self.run_schedule(PREREQ, schedule)
                on = self.run_schedule(ON, schedule)
                self.assertEqual(on["counters"].get("cancelled", 0), int(fires))
                if not fires:
                    self.assertEqual(_strip(on), _strip(base))
                    continue
                # Baseline: the stale reply's frame plays and is cut at EOU.
                self.assertGreater(base["stale_audio_sec"], 0.3)
                self.assertEqual(base["interrupt_calls"], [False])
                # ON: cancelled exactly once, non-force, at the final; the late
                # frame is rejected; nothing stale is heard.
                self.assertEqual(on["interrupt_calls"], [False])
                self.assertIn(("frame_vetoed", 2.6), on["events"])
                self.assertEqual(on["stale_audio_sec"], 0.0)
                self.assertFalse(on["first_audio"])
                self._assert_continuation_owned(on)

    def _assert_continuation_owned(self, on):
        self.assertEqual(on["counters"]["continuation_routed"], 1)
        self.assertFalse(on["stopped"])
        # The still-owed next objective is asked; nothing was credited to it.
        self.assertEqual(on["objective"], _Q2)
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn(_FIRST, str(on["boundaries"][0]))
        # Same logical exchange (revision), not a new one.
        self.assertEqual(on["exchange"]["id"], 1)
        self.assertGreaterEqual(on["exchange"]["revision"], 2)
        self.assertEqual(on["interrupt_reasks"], {})

    def test_slow_reply_two_resumption_patterns_cancel_and_help(self):
        # Pattern A: one long final (correction) during a slow reply (frame 3.6 s,
        # final 2.67 s, EOU 3.47 s... frame lands after EOU in baseline? no: the
        # 1.5 s resumption's EOU is 4.17 s, after the 3.6 s frame).
        # Pattern B: two short finals that only together carry 3 content words.
        patterns = {
            "single_final_correction": _Schedule(resume=1.5, frame=3.6, finals=(_CORRECTION,),
                                                 handle_drain=1.0),
            "split_finals": _Schedule(resume=0.3, frame=2.9, finals=(_CONT_A, _CONT_B),
                                      final_gap=0.3, handle_drain=1.0),
        }
        for name, schedule in patterns.items():
            with self.subTest(pattern=name):
                base = self.run_schedule(PREREQ, schedule)
                on = self.run_schedule(ON, schedule)
                self.assertEqual(on["counters"]["cancelled"], 1, on["events"])
                self.assertGreater(base["stale_audio_sec"], 0.0)
                self.assertEqual(on["stale_audio_sec"], 0.0)
                self.assertEqual(on["interrupt_calls"], [False])
                self._assert_continuation_owned(on)

    def test_frame_threshold_plus_minus_one_ms_around_the_words(self):
        # Words (final) arrive at 2.17 s. Frame 1 ms before: released, no cancel.
        # Frame at the same ms or 1 ms after the words: cancelled + rejected.
        for frame, fires in ((2.169, False), (2.170, None), (2.171, True)):
            with self.subTest(frame=frame):
                on = self.run_schedule(ON, _Schedule(resume=0.3, frame=frame))
                if fires is None:
                    # Same tick: whichever lands first decides, never both.
                    kinds = [kind for kind, _ in on["events"]]
                    fires = kinds.index("final") < kinds.index(
                        "frame" if "frame" in kinds else "frame_vetoed")
                self.assertEqual(on["counters"].get("cancelled", 0), int(fires), on["events"])
                if not fires:
                    self.assertEqual(on["counters"].get("abandoned_first_output"), 1)

    def test_cough_backchannel_and_short_answer_never_cancel(self):
        for finals in (("Hmm hmm hmm.",), ("Yes yes yes",), ("Yes I am.",), ()):
            with self.subTest(finals=finals):
                schedule = _Schedule(resume=0.3, frame=2.6, finals=finals)
                base = self.run_schedule(PREREQ, schedule)
                on = self.run_schedule(ON, schedule)
                self.assertNotIn("cancelled", on["counters"])
                self.assertEqual(_strip(on), _strip(base))

    def test_non_interruptible_handle_is_left_alone(self):
        schedule = _Schedule(resume=0.3, frame=2.6, handle=_Handle(allow=False))
        on = self.run_virtual(lambda clock: self._scenario(clock, schedule), ON)
        self.assertNotIn("cancelled", on["counters"])
        self.assertEqual(on["counters"]["abandoned_non_interruptible"], 1)

    def test_dark_profiles_equal_the_baseline_exactly(self):
        schedule = _Schedule(resume=0.3, frame=2.6)
        base = self.run_schedule(OFF, schedule)
        for profile in (MASTER_OFF_ALL_ON, _profile(True, False, False, False)):
            with self.subTest(profile=profile):
                self.assertEqual(self.run_schedule(profile, schedule), base)
        self.assertIsNone(base["counters"])

    def test_s04_on_with_s01_and_s02_off_equals_its_baseline(self):
        # Master ON, S04 ON, both prerequisites OFF: inert (credit guard named
        # first) and identical to the same profile with S04 OFF.
        schedule = _Schedule(resume=0.3, frame=2.6)
        captured = []
        with patch.object(agent_mod, "_m036_stale_canceller", side_effect=_wrap(captured)):
            inert = self.run_schedule(_profile(True, False, False, True), schedule)
        self.assertEqual(captured, [None])
        self.assertIsNone(inert["counters"])
        self.assertEqual(inert, self.run_schedule(_profile(True, False, False, False), schedule))

    def test_continuation_router_inactive_is_inert_and_equals_its_baseline(self):
        # Objective preemption on deactivates the continuation router: S04
        # must stay inert and equal S04 OFF on the same profile.
        schedule = _Schedule(resume=0.3, frame=2.6)
        with patch.object(phone, "phone_objective_preemptive_enabled", return_value=True):
            captured = []
            with patch.object(agent_mod, "_m036_stale_canceller", side_effect=_wrap(captured)):
                inert = self.run_schedule(ON, schedule)
            plain = self.run_schedule(PREREQ, schedule)
        self.assertEqual(captured, [None])
        self.assertIsNone(inert["counters"])
        self.assertEqual(inert, plain)

    def test_interim_events_never_cancel_only_the_final_does(self):
        # Interims (absent from the real 1.6.4 Sarvam stream) carry content
        # words while the candidate speaks; only the final may cancel.
        settles_yes = _Schedule(resume=0.3, frame=2.6, finals=("Yes.",),
                                interims=(_CONT, _CORRECTION))
        base = self.run_schedule(PREREQ, settles_yes)
        on = self.run_schedule(ON, settles_yes)
        self.assertIn("interim", [kind for kind, _ in on["events"]])
        self.assertNotIn("cancelled", on["counters"])
        self.assertEqual(on["counters"].get("interim_ignored"), 2)
        self.assertEqual(_strip(on), _strip(base))
        with_final = _Schedule(resume=0.3, frame=2.6, interims=(_CONT,), handle_drain=1.0)
        on = self.run_schedule(ON, with_final)
        self.assertEqual(on["counters"]["cancelled"], 1)
        self.assertEqual(on["counters"]["interim_ignored"], 1)
        self.assertEqual(on["stale_audio_sec"], 0.0)

    def test_missing_prerequisite_is_inert_and_equals_its_baseline(self):
        schedule = _Schedule(resume=0.3, frame=2.6)
        for profile, reason in ((S01_OFF, "requires_credit_guard"),
                                (S02_OFF, "requires_recovery_owner")):
            with self.subTest(reason=reason):
                plain = dict(profile, PHONE_STALE_REPLY_CANCEL="off")
                captured = []

                def scenario(clock):
                    return self._scenario(clock, schedule)
                with patch.object(agent_mod, "_m036_stale_canceller",
                                  side_effect=_wrap(captured)):
                    inert = self.run_virtual(scenario, profile)
                self.assertEqual(captured, [None])
                self.assertEqual(inert, self.run_schedule(plain, schedule))

    def test_cancelled_generation_deadline_restarts_then_s02_owns_one_fallback(self):
        # The final (2.17 s) cancels the reply; the end of turn is lost for
        # 9 s. The first-audio deadline restarts at the cancellation, so the
        # watchdog never fires at the stale arm's 4.0 s while the continuation
        # is committing; S02 then owns ONE bounded fallback (no double ask),
        # and teardown leaves no task behind (run_virtual checks).
        # Recovery is due 4.0 s after the resumption's own VAD end (1.3 s),
        # not 4.0 s after the cancellation (2.17 s): the binding budget.
        schedule = _Schedule(resume=0.3, frame=None, eou_lag=9.0)
        on = self.run_virtual(lambda clock: self._scenario(clock, schedule), ON)
        self.assertEqual(on["counters"]["cancelled"], 1)
        self.assertEqual(on["counters"]["ownership_transferred"], 1)
        self.assertEqual(on["last_vad_end"], 1.3)
        self.assertEqual(len(on["says"]), 1, on["says"])
        self.assertGreaterEqual(on["says"][0], 2.17 + sc.QUIET_GRACE_SEC)
        self.assertLessEqual(on["says"][0], 1.3 + 4.0 + 0.05)
        base = self.run_virtual(lambda clock: self._scenario(clock, schedule), PREREQ)
        self.assertEqual(len(base["says"]), 1)
        self.assertNotIn("cancelled", base["counters"] or {})

    def test_eou_late_after_the_stale_arm_deadline_never_doubles_the_ask(self):
        # Slow reply, resumption final at 2.67 s, endpointing at its 2.0 s max:
        # the continuation commits at 4.67 s, after the stale arm's 4.0 s. The
        # restarted deadline means no fallback plays before the continuation.
        schedule = _Schedule(resume=0.8, frame=None, eou_lag=2.0)
        on = self.run_virtual(lambda clock: self._scenario(clock, schedule), ON)
        self.assertEqual(on["counters"]["cancelled"], 1)
        self.assertEqual(on["says"], [])
        self.assertEqual(on["objective"], _Q2)
        self.assertFalse(on["stopped"])

    def test_second_eligible_resumption_keeps_the_recovery_reserve(self):
        schedule = _Schedule(resume=0.3, frame=2.6, handle_drain=1.0)
        on = self.run_virtual(lambda clock: self._scenario(clock, schedule, rounds=3), ON)
        self.assertEqual(on["counters"]["cancelled"], 2)
        self.assertEqual(on["counters"]["reserve_kept"], 1)
        self.assertNotIn("cap_reached", on["counters"])
        first, second, third = on["rounds"]
        # S04 spends one shared slot per exchange: the second resumption of
        # exchange 1 is left to the SDK's own end-of-turn cut (a new exchange
        # starts), and exchange 2's reply is again eligible once.
        self.assertEqual([r["exchange_id"] for r in on["rounds"]], [1, 2, 2])
        for cancelled in (first, third):
            self.assertEqual(cancelled["stale_audio_sec"], 0.0)
            self.assertIn("frame_vetoed", [kind for kind, _ in cancelled["events"]])
        self.assertGreater(second["stale_audio_sec"], 0.0)
        self.assertEqual(on["keys"], ["k1"])
        base = self.run_virtual(lambda clock: self._scenario(clock, schedule, rounds=3), PREREQ)
        self.assertTrue(all(r["stale_audio_sec"] > 0 for r in base["rounds"]))

    def test_cancels_then_a_stalled_or_empty_reply_get_exactly_one_fallback(self):
        # Review finding: S04 cancellations must never leave S02 at the shared
        # cap. Two eligible resumptions in one answer, then the next reply of
        # the exchange stalls (no frame) or is guard-rejected (empty): exactly
        # one fallback, within the 7 s healthy target of the last speech end.
        schedule = _Schedule(resume=0.3, frame=2.6, handle_drain=1.0)
        for tail in ("stall", "empty"):
            for profile in (ON, PREREQ):
                with self.subTest(tail=tail, s04=profile is ON):
                    run = self.run_virtual(lambda clock: self._scenario(
                        clock, schedule, rounds=2, tail=tail, settle=15.0), profile)
                    self.assertEqual(len(run["says"]), 1, run["says"])
                    gap = run["says"][0] - run["last_vad_end"]
                    self.assertGreater(gap, 0.0)
                    self.assertLessEqual(gap, phone_recovery.HEALTHY_TARGET_SEC, run["says"])
                    if profile is ON:
                        self.assertEqual(run["counters"]["cancelled"], 1)
                        self.assertEqual(run["counters"]["reserve_kept"], 1)

    def test_callback_request_during_cancellation_keeps_the_callback_path(self):
        # The continuation is a callback request. S04 cancels the stale reply
        # but routes nothing itself: the turn's outcome equals the baseline in
        # which the SDK interrupts the same unplayed reply at end of turn.
        schedule = _Schedule(resume=0.3, frame=None,
                             finals=("Can you call me back tomorrow evening please?",))
        on = self.run_virtual(lambda clock: self._scenario(clock, schedule), ON)
        base = self.run_virtual(lambda clock: self._scenario(clock, schedule), PREREQ)
        self.assertEqual(on["counters"]["cancelled"], 1)
        for key in ("objective", "phase", "keys", "boundaries", "stopped", "instruction",
                    "terminal", "answer_reasks", "interrupt_reasks", "continuations",
                    "interrupt_calls", "says"):
            self.assertEqual(on[key], base[key], key)


def _wrap(captured):
    original = agent_mod._m036_stale_canceller

    def build(**kwargs):
        value = original(**kwargs)
        captured.append(value)
        return value
    return build


class TestS04AfterAConsumedClarification(_ReplayHarness):
    """Review nit: an S04 continuation keeps the cancelled reply's exchange id,
    so right after a consumed conflict clarification it stays IN that consumed
    exchange. That is the intended membership: the cancelled reply (the owed
    k2 re-ask) was never heard, so the continuation can only be more of the
    clarification, and the consumed fence must keep it off k2 even when it
    reads like a k2 answer (the Call A shape). The real k2 answer then owns k2.
    """

    RESUME = {"current_role": {"title": "Data Engineer"}}

    async def test_s04_continuation_after_a_consumed_clarification_never_takes_k2(self):
        fragment = "I could probably join within a month or so anyway."
        with patch.dict(os.environ, ON), patch.object(
            phone, "judge_phone_coverage", new_callable=AsyncMock,
            return_value=phone.PhoneCoverageVerdict(True, None, "model"),
        ):
            agent, _, _, client, hooks = await self._coordinator(
                judge=True, resume_facts=self.RESUME,
            )
            canceller = agent._m036_stale_cancel
            self.assertIsInstance(canceller, sc.StaleReplyCanceller)
            await self._turn(hooks, _CONFLICT_ANSWER)
            await self._drain_commits(client, 1)
            await self._deliver(agent, False)          # probe played: pending armed
            await self._turn(hooks, _RECONCILE)        # consumed on this exchange
            clar_exchange = agent._exchange_state["id"]
            self.assertIn(clar_exchange, agent._conflict_consumed_exchange_ids)
            # The owed k2 re-ask is generated; the candidate resumes before any
            # frame and S04 cancels it on the continuation's final.
            await agent._on_reply_expected()
            handle = _FakeHandle()
            hooks["speech_sequence"][0] += 1
            hooks["reply_handle"][0] = handle
            hooks["reply_started"].set()
            hooks["speech_first_audio"].clear()
            sc.dispatch_speech_created(agent, types.SimpleNamespace(
                speech_handle=handle, source="generate_reply"))
            now = agent_mod._monotonic()
            sc.dispatch_vad(agent, "start_of_speech",
                            types.SimpleNamespace(speech_duration=0.05), now)
            sc.dispatch_vad(agent, "end_of_speech",
                            types.SimpleNamespace(speech_duration=1.0), now)
            sc.dispatch_transcript(agent, types.SimpleNamespace(
                transcript=fragment, is_final=True))
            self.assertEqual(canceller.counters.get("cancelled"), 1, canceller.counters)
            self.assertEqual(handle.calls, [False])
            # The continuation commits: same (consumed) exchange, routed once.
            await self._turn(hooks, fragment)
            self.assertEqual(agent._exchange_state["id"], clar_exchange)
            self.assertEqual(canceller.counters["continuation_routed"], 1)
            for _ in range(30):
                await asyncio.sleep(0.005)
            self.assertEqual(client.committed_keys, ["k1"])
            # The k2 ask plays; the real k2 answer owns the key.
            hooks["reply_started"].clear()
            hooks["speech_first_audio"].set()
            hooks["latest_assistant"][0] = _Q2
            await self._turn(hooks, _ANSWER_2)
            self.assertTrue(await self._drain_commits(client, 2))
            charged = self._charged(client)
            self.assertEqual(client.committed_keys, ["k1", "k2"])
            self.assertIn("thirty days", charged["k2"])
            for key, text in charged.items():
                self.assertNotIn("month or so", text, key)
            await asyncio.gather(*canceller.retire(), return_exceptions=True)
            await self._close(hooks)


# ═════════════════════════════════════════════════════════════════════════
# Wiring and packaging pins
# ═════════════════════════════════════════════════════════════════════════

class TestWiring(unittest.TestCase):
    def test_env_contract_and_manifests(self):
        flag = "PHONE_STALE_REPLY_CANCEL"
        schema = json.loads((_REPO / "config" / "environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][flag],
                         {"requiredInProduction": False, "secret": False})
        for name, component in schema["components"].items():
            if name != "voice-livekit":
                self.assertNotIn(flag, component.get("variables", {}))
        self.assertIn(f"{flag}=off", (_VL / ".env.example").read_text(encoding="utf-8").splitlines())
        toml = (_VL / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertEqual(re.findall(rf'^\s*{flag}\s*=\s*"([^"]*)"', toml, re.M), ["off"])
        self.assertNotIn(flag, (_VL / "fly.toml").read_text(encoding="utf-8"))

    def test_module_packaging_ci_and_literal_reads(self):
        copy = [line for line in (_VL / "Dockerfile").read_text(encoding="utf-8").splitlines()
                if line.startswith("COPY agent.py")]
        self.assertEqual(len(copy), 1)
        self.assertIn(" phone_stale_cancel.py ", copy[0])
        quality = (_REPO / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        self.assertIn("app/voice-livekit/phone_stale_cancel.py", quality)
        self.assertIn("PHONE_STALE_REPLY_SDK_REQUIRED=1 /tmp/ns-venv/bin/python -m unittest "
                      "tests.test_m036_stale_reply_sdk", quality)
        source = (_VL / "phone_stale_cancel.py").read_text(encoding="utf-8")
        self.assertEqual(set(re.findall(r'os\.getenv\("([A-Z0-9_]+)"\)', source)),
                         {"PHONE_STALE_REPLY_CANCEL"})
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)  # M036 S11: the one master reader
        self.assertNotIn("import agent", source)
        self.assertNotIn("livekit", source.split('"""', 2)[2])

    def test_never_session_interrupt_never_force(self):
        source = (_VL / "phone_stale_cancel.py").read_text(encoding="utf-8")
        calls = re.findall(r"\.interrupt\(([^)]*)\)", source)
        self.assertEqual(set(calls), {"force=False"})
        self.assertNotIn("session.interrupt", source)

    @staticmethod
    def _function(name):
        tree = ast.parse((_VL / "agent.py").read_text(encoding="utf-8"))
        found = [node for node in ast.walk(tree)
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name]
        assert len(found) == 1, name
        return found[0]

    def test_session_hooks_forward_every_event(self):
        vad = ast.unparse(self._function("_on_phone_vad_event"))
        lines = vad.splitlines()
        s02 = next(i for i, l in enumerate(lines) if "phone_recovery.note_vad_event" in l)
        self.assertIn("phone_stale_cancel.dispatch_vad(_m036_stale_agent(), event_type, event, "
                      "_monotonic())", lines[s02 + 1])
        transcript = ast.unparse(self._function("_on_phone_transcript_activity"))
        self.assertIn("phone_stale_cancel.dispatch_transcript(_m036_stale_agent(), event)", transcript)
        created = ast.unparse(self._function("_on_phone_speech_created"))
        self.assertLess(created.index("reply_handle[0] = "),
                        created.index("phone_stale_cancel.dispatch_speech_created"))

    def test_frame_veto_sits_after_the_first_frame_callback(self):
        source = (_VL / "phone.py").read_text(encoding="utf-8")
        self.assertEqual(source.count('getattr(self, "_m036_frame_veto", None)'), 1)
        veto = source.index('getattr(self, "_m036_frame_veto", None)')
        first = source.index("async def _note_first_frame() -> bool:")
        callback = source.index("callback = self._on_tts_first_frame", first)
        self.assertLess(veto, first)
        self.assertIn("return not _m036_frame_vetoed()", source[first:callback])
        after = source.index("if _m036_frame_vetoed():", callback)
        self.assertLess(after, source.index("if min_chars <= 0:", callback))

    def test_veto_is_keyed_by_the_sdk_speech_context(self):
        # The canceller is built with the SDK speech-context reader, which
        # reads the 1.6.4 contextvar (pinned live in the real-SDK step).
        source = (_VL / "agent.py").read_text(encoding="utf-8")
        build = ast.get_source_segment(source, self._function("_m036_stale_canceller"))
        self.assertIn("stream_speech=_m036_sdk_stream_speech", build)
        helper = ast.get_source_segment(source, self._function("_m036_sdk_stream_speech"))
        self.assertIn("from livekit.agents.voice import agent_activity", helper)
        self.assertIn('"_SpeechHandleContextVar"', helper)
        self.assertIn("contextvars.ContextVar", helper)
        self.assertIn("def _m036_sdk_stream_speech", source)

    def test_browser_and_r1_never_import_the_module(self):
        for path in _VL.glob("r1_*.py"):
            self.assertNotIn("phone_stale_cancel", path.read_text(encoding="utf-8"), path.name)


class TestBrowserAgentUntouched(unittest.TestCase):
    def test_phone_agent_without_canceller_has_no_veto(self):
        class Base:
            def __init__(self, instructions=""):
                self.instructions = instructions
        agent = phone.phone_agent_class(Base)(
            "x", client=MagicMock(), attempt_id="a", say=MagicMock(), native_turns=True)
        self.assertIsNone(getattr(agent, "_m036_frame_veto", None))
        self.assertIsNone(getattr(agent, "_m036_stale_cancel", None))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
