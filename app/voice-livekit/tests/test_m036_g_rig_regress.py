"""M036 lane G: regressions found by the live-like audio rig (2026-11-29).

Built from the rig evidence of bundle d163b373 against today's bot (58 calls),
synthetic text only:

* HELD-BANK FLOOR (S01). LiveKit banks a final the word floor refuses; the next
  end-of-turn then ran on the bank alone and committed before the new speech's
  own final, so every later commit was one utterance late
  (constant_backchannels: "Yes, okay." credited to the role question, "Mm-hmm."
  to notice, "30 days." lost; pause_then_resume: 12 notice re-asks, no goodbye).
* OVERLAP ASK BOUND (S01). Every lagged turn read as "overlapping", so the
  capped overlap ask repeated on one key for ever (pause_then_resume).
* V4 BACKCHANNEL SPELLING (S03). Saaras v4 writes "Mm-hmm." where v3 wrote
  "Hmm hmm"; only the v3 spelling was a filler, so a bare "Mm-hmm." became an
  answer.
* V4 SILENCE RUNS (S10). bulbul:v4-flash returned a first word and then 17-32 s
  of near-silent audio inside one reply (4 calls); dead air while "speaking".

Each behaviour is dark unless the master and its own child are on.
"""

from __future__ import annotations

import asyncio
import os
import struct
import time
import types
import unittest
from unittest.mock import AsyncMock, patch

from tests import test_phone_overlap_merge as overlap

import endpointing_phase
import phone
import phone_tts

agent_mod = overlap.agent_mod
T0 = overlap.T0

S01_ON = {"PHONE_M036_BUNDLE": "on", "PHONE_INTERRUPTED_CREDIT_GUARD": "on"}
S01_OFF = {"PHONE_M036_BUNDLE": "on", "PHONE_INTERRUPTED_CREDIT_GUARD": "off"}


# â”€â”€ held-bank floor â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

class _Loop:
    """call_later stand-in: timers run only when the test fires them."""

    def __init__(self):
        self.timers = []

    def call_later(self, delay, fn):
        timer = types.SimpleNamespace(delay=delay, fn=fn, cancelled=False)
        timer.cancel = lambda: setattr(timer, "cancelled", True)
        self.timers.append(timer)
        return timer

    def fire(self):
        pending = [t for t in self.timers if not t.cancelled]
        self.timers = []
        for timer in pending:
            timer.fn()


class TestHeldBankFloor(unittest.TestCase):
    def make(self, *, active=True, max_delay=2.0, base=0.3, bot=True):
        self.applied = []
        self.speaking = {"value": False}
        self.bot = {"value": bot}
        self.loop = _Loop()
        self.log = []
        floor = endpointing_phase.HeldBankFloor(
            apply_min=self.applied.append,
            base_min=lambda: base,
            max_delay=lambda: max_delay,
            active=lambda: active,
            speaking=lambda: self.speaking["value"],
            bot_speaking=lambda: self.bot["value"],
            call_later=self.loop.call_later,
            log=lambda *a, **k: self.log.append(k.get("error_category")),
        )
        return floor

    def test_a_final_with_no_bank_and_the_candidate_quiet_never_raises(self):
        # Review finding 8: no final over a live bot speech (no bank) and the
        # candidate quiet: the turn only waits on end-of-turn (an "incomplete"
        # max wait); no later final is due, so the minimum stays.
        floor = self.make(bot=False)
        floor.on_final()
        self.loop.fire()
        self.assertFalse(floor.raised)
        self.assertEqual(self.applied, [])
        self.assertIsNone(floor.on_turn())

    def test_long_monologue_mid_utterance_final_raises_without_a_bank(self):
        # Review finding 4 (long_monologue, old arm): "I scheduled shifts."
        # (final 26.73 s) was committed ALONE at the first pause (58.83 s),
        # before the 59.22 s final, and the rest of the role answer was filed
        # under notice. The candidate is still talking at the check, so the
        # tail's own final is due: the floor holds the commit for it.
        floor = self.make(bot=False)
        self.speaking["value"] = True
        floor.on_final()
        self.loop.fire()
        self.assertTrue(floor.raised)
        self.speaking["value"] = False
        floor.note_speech_start(T0 + 9000)
        floor.on_final()  # the tail's final after the pause
        self.assertFalse(floor.raised)
        self.assertEqual(self.applied, [1.5, 0.3])
        # No bank: the turn keeps the SDK's own speech-start anchor.
        self.assertIsNone(floor.on_turn())

    def test_a_bank_earlier_in_the_turn_still_raises_after_the_bot_stops(self):
        # "Yes, okay." over the line (a bank), then more speech after the
        # line ended: the turn still carries the bank, so the floor holds.
        floor = self.make()
        floor.on_final()
        self.bot["value"] = False
        self.speaking["value"] = True
        floor.on_final()
        self.loop.fire()
        self.assertTrue(floor.raised)

    def test_on_turn_returns_the_newest_onset_only_for_a_held_turn(self):
        floor = self.make()
        floor.note_speech_start(T0 + 1000)   # the bank's speech
        floor.on_final()
        self.loop.fire()
        floor.note_speech_start(T0 + 9000)   # the answer after the re-ask
        self.assertEqual(floor.on_turn(), T0 + 9000)
        # The next turn carried no bank: no onset is reported.
        floor.note_speech_start(T0 + 15000)
        self.assertIsNone(floor.on_turn())
        for bad in (True, None, "x", -5):
            floor.note_speech_start(bad)
        floor.on_final()
        self.loop.fire()
        self.assertEqual(floor.on_turn(), T0 + 15000)

    def test_constant_backchannels_bank_raises_then_its_final_drops_it(self):
        # "Yes, okay." over the role question: the SDK banks it (no commit).
        floor = self.make()
        floor.on_final()
        self.loop.fire()
        self.assertTrue(floor.raised)
        self.assertEqual(self.applied, [1.5])
        # The candidate answers; at the end of that speech the SDK waits at
        # least 1.5 s, so the answer's own final arrives first and drops it.
        self.speaking["value"] = True
        self.speaking["value"] = False
        floor.on_final()
        self.assertFalse(floor.raised)
        self.assertEqual(self.applied, [1.5, 0.3])
        # The commit of bank + answer: nothing more to undo.
        floor.on_turn()
        self.assertEqual(self.applied, [1.5, 0.3])
        self.assertEqual(self.log, ["raised", "dropped_on_final"])

    def test_a_committed_final_never_raises(self):
        floor = self.make()
        floor.on_final()
        floor.on_turn()  # the SDK committed it inside the check window
        self.loop.fire()
        self.assertFalse(floor.raised)
        self.assertEqual(self.applied, [])

    def test_a_final_while_the_candidate_is_still_talking_keeps_the_floor(self):
        floor = self.make()
        floor.on_final()
        self.loop.fire()
        self.speaking["value"] = True
        floor.on_final()  # a mid-utterance final: the tail's final is still due
        self.assertTrue(floor.raised)
        floor.on_turn()
        self.assertFalse(floor.raised)
        self.assertEqual(self.applied, [1.5, 0.3])

    def test_outside_the_screening_phase_nothing_is_raised(self):
        floor = self.make(active=False)
        floor.on_final()
        self.loop.fire()
        self.assertEqual(self.applied, [])

    def test_the_floor_never_exceeds_the_max_and_never_lowers_the_minimum(self):
        floor = self.make(max_delay=0.8)
        floor.on_final()
        self.loop.fire()
        self.assertEqual(self.applied, [0.8])
        floor.on_turn()
        floor2 = self.make(max_delay=0.3)
        floor2.on_final()
        self.loop.fire()
        self.assertEqual(self.applied, [])

    def test_the_per_question_minimum_survives_the_floor(self):
        floor = self.make()
        floor.on_final()
        self.loop.fire()
        floor.apply_base(0.8)  # an open question starts playing meanwhile
        self.assertEqual(self.applied, [1.5])
        floor.on_turn()
        self.assertEqual(self.applied, [1.5, 0.8])
        floor.apply_base(0.3)
        self.assertEqual(self.applied, [1.5, 0.8, 0.3])

    def test_a_setter_failure_never_escapes(self):
        floor = endpointing_phase.HeldBankFloor(
            apply_min=lambda value: (_ for _ in ()).throw(RuntimeError("closed")),
            base_min=lambda: 0.3, max_delay=lambda: 2.0, active=lambda: True,
            speaking=lambda: False, bot_speaking=lambda: True,
            call_later=_Loop().call_later,
        )
        floor.on_final()
        floor._check(floor._final_seq, floor._turn_seq)
        floor.on_turn()
        self.assertIn("apply_failed", floor.counts)


class _FakeSession:
    def __init__(self):
        self.mins = []
        self.handlers = {}
        self.current_speech = None  # the bot's live speech, if any
        self.agent_state = "listening"

    def update_options(self, *, endpointing_opts):
        self.mins.append(endpointing_opts["min_delay"])

    def on(self, name, fn):
        self.handlers.setdefault(name, []).append(fn)

    def off(self, name, fn):
        self.handlers[name].remove(fn)

    def emit_final(self, text):
        for fn in list(self.handlers.get("user_input_transcribed", [])):
            fn(types.SimpleNamespace(is_final=True, transcript=text))

    def emit_speaking(self, created_at):
        for fn in list(self.handlers.get("user_state_changed", [])):
            fn(types.SimpleNamespace(new_state="speaking", old_state="listening",
                                     created_at=created_at))


class TestFloorInstall(unittest.IsolatedAsyncioTestCase):
    """The coordinator installs the floor only with S01 on, on fixed-local
    endpointing; the per-question class then applies through it."""

    def phase(self, applied):
        return endpointing_phase.PhoneEndpointingPhase(
            active=lambda: True, open_min_sec=lambda: 0.8, short_min_sec=lambda: 0.3,
            apply_min=applied.append)

    async def test_off_installs_nothing(self):
        session = _FakeSession()
        agent = types.SimpleNamespace(_endpointing_phase=self.phase([]))
        floor = agent_mod._m036_install_bank_floor(
            session=session, agent=agent, enabled=False,
            speaking=lambda: False, active=lambda: True)
        self.assertIsNone(floor)
        self.assertEqual(session.handlers, {})
        self.assertIsNone(agent._endpointing_phase._floor)

    async def test_on_hears_finals_and_keeps_the_question_minimum(self):
        session = _FakeSession()
        direct = []
        agent = types.SimpleNamespace(_endpointing_phase=self.phase(direct))
        # The deployed bounds (fly.phone.toml): static 0.3 / 2.0, open 0.8.
        deployed = {"PHONE_TURN_DETECTION": "local", "PHONE_STATIC_ENDPOINTING_MIN_DELAY_SEC": "0.3",
                    "PHONE_STATIC_ENDPOINTING_MAX_DELAY_SEC": "2.0"}
        env = patch.dict(os.environ, deployed)
        env.start()
        self.addCleanup(env.stop)
        floor = agent_mod._m036_install_bank_floor(
            session=session, agent=agent, enabled=True,
            speaking=lambda: False, active=lambda: True)
        self.assertIsNotNone(floor)
        # An open question plays: its 0.8 s minimum goes through the floor.
        agent._endpointing_phase.note_spoken_question(
            phase="screening", objective="Tell me about your role.")
        self.assertEqual((direct, session.mins), ([], [0.8]))
        session.current_speech = object()  # the role question is playing
        now = round(time.time(), 3)
        session.emit_speaking(now - 8.0)
        session.emit_final("Yes, okay.")  # banked: no commit follows
        session.current_speech = None
        await asyncio.sleep(endpointing_phase.HELD_CHECK_SEC + 0.2)
        self.assertEqual(session.mins, [0.8, 1.5])
        session.emit_speaking(now)  # the answer starts (the event's created_at)
        session.emit_final("I managed operations for five years.")
        self.assertEqual(session.mins, [0.8, 1.5, 0.8])
        self.assertEqual(floor.on_turn(), int(round(now * 1000)))
        floor.close()
        self.assertEqual(session.handlers["user_input_transcribed"], [])
        self.assertEqual(session.handlers["user_state_changed"], [])
        self.assertIsNone(agent._endpointing_phase._floor)

    async def test_a_final_with_the_bot_silent_is_not_a_bank(self):
        session = _FakeSession()
        agent = types.SimpleNamespace(_endpointing_phase=self.phase([]))
        env = patch.dict(os.environ, {"PHONE_TURN_DETECTION": "local",
                                      "PHONE_STATIC_ENDPOINTING_MAX_DELAY_SEC": "2.0"})
        env.start()
        self.addCleanup(env.stop)
        floor = agent_mod._m036_install_bank_floor(
            session=session, agent=agent, enabled=True,
            speaking=lambda: False, active=lambda: True)
        session.emit_final("I scheduled shifts.")  # bot silent, candidate quiet
        await asyncio.sleep(endpointing_phase.HELD_CHECK_SEC + 0.2)
        self.assertFalse(floor.raised)
        self.assertEqual(session.mins, [])
        floor.close()

    def test_reader_is_off_without_master_or_child(self):
        for env in ({}, {"PHONE_INTERRUPTED_CREDIT_GUARD": "on"}, S01_OFF):
            with self.subTest(env=env), patch.dict(os.environ, {}, clear=True):
                os.environ.update(env)
                self.assertFalse(phone.phone_interrupted_credit_guard_enabled())


# â”€â”€ overlap ask bound â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

class _LagRig(overlap._Rig):
    """pause_then_resume's shape: each committed turn started before the line
    that asked the owed question (one utterance late), so every turn reads as
    an overlap of a question the candidate already heard in full."""

    LAGGED = "Thirty days."

    def deliver_line(self, anchor_ms):
        h = self.hooks
        h["reply_started"].set()
        h["speech_first_audio"].set()
        h["reply_handle"][0] = overlap.fixtures._FakeSpeech(interrupted=False)
        self.agent._prior_turn_interrupted_snapshot()["value"] = False
        h["latest_assistant"][0] = self.q[1].spoken_text
        h["latest_assistant_anchor"][0] = anchor_ms
        h["assistant_delivery_complete"].set()

    async def lagged_rounds(self, rounds):
        await self.answer_first_question()
        h = self.hooks
        # The advance reply to Q1 asks "role" and plays in full.
        h["speech_sequence"][0] = self.agent._advance_reply["seq"]
        self.deliver_line(T0 + 6000)
        anchor = T0 + 6000
        for index in range(rounds):
            started = anchor - 900  # began before the latest line: "overlap"
            await self.turn(self.LAGGED, started)
            self.reply_created()
            if len(self.client.committed_keys) >= 2:
                break
            anchor += 8000
            self.deliver_line(anchor)
        await asyncio.sleep(0.8)


class TestPreQuestionWordsAreNeverCredited(_LagRig):
    """Review finding 2: the former per-key bound let words spoken BEFORE the
    question be credited to it after one capped ask. Without it, speech that
    really began before every ask stays with the answer it continues: the
    question is asked again, never marked answered by those words."""

    ENV = S01_ON

    async def test_speech_that_began_before_every_ask_never_answers_it(self):
        await self.lagged_rounds(4)
        overlap_cats = self.categories("phone_turn_overlap")
        self.assertNotIn("overlap_ask_bounded", overlap_cats)
        self.assertIn("overlap_ask_capped", overlap_cats)
        self.assertEqual(self.client.committed_keys, ["intro"])


class TestPreQuestionWordsWithoutS01(_LagRig):
    ENV = S01_OFF

    async def test_without_s01_the_inherited_router_is_unchanged(self):
        await self.lagged_rounds(4)
        self.assertNotIn("overlap_ask_bounded", self.categories("phone_turn_overlap"))
        self.assertNotIn(
            "overlap_bank_floor_newest_speech",
            self.categories("phone_interrupted_recovery"))
        self.assertEqual(self.client.committed_keys, ["intro"])


# â”€â”€ a floor-held turn is decided by its newest speech â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

class _FloorRig(_LagRig):
    """drop_reconnect (lane G tree r3, 45.57 s): "30 days." was banked under
    the cut notice line; the bot asked notice again; the candidate said "30
    days." after it. The floor made one commit of both ("30 days. 30 days."),
    which kept the BANK's speech start, before the latest line, so it read as
    an overlap and notice was asked twice more. The floor now reports the
    newest speech onset of a held turn."""

    ONSET = None  # the floor's report for the next turn (wall ms) or None

    async def asyncSetUp(self):
        self.floor_reports = []

        def on_turn():
            value = self.ONSET if self.floor_reports else None
            self.floor_reports.append(value)
            return value

        fake = types.SimpleNamespace(on_turn=on_turn, close=lambda: None)
        installer = patch.object(agent_mod, "_m036_install_bank_floor", return_value=fake)
        installer.start()
        self.addCleanup(installer.stop)
        await super().asyncSetUp()

    async def merged_answer(self):
        await self.answer_first_question()   # the floor reports None here
        h = self.hooks
        h["speech_sequence"][0] = self.agent._advance_reply["seq"]
        self.deliver_line(T0 + 6000)          # the re-ask plays in full
        await self.turn("Thirty days. Thirty days.", T0 + 6000 - 900)
        await asyncio.sleep(0.8)


class TestFloorHeldTurnAfterTheLine(_FloorRig):
    ENV = S01_ON
    ONSET = T0 + 6000 + 2500  # the newest words began after the re-ask

    async def test_the_merged_answer_is_credited_not_reasked(self):
        await self.merged_answer()
        self.assertIn(
            "overlap_bank_floor_newest_speech",
            self.categories("phone_interrupted_recovery"))
        self.assertNotIn("overlap_reask", self.categories("phone_turn_overlap"))
        self.assertNotIn("overlap_ask_capped", self.categories("phone_turn_overlap"))
        self.assertEqual(self.client.committed_keys[:2], ["intro", "role"])


class TestFloorHeldTurnInsideTheMargin(_FloorRig):
    ENV = S01_ON
    ONSET = T0 + 6000 + getattr(agent_mod, "M036_HELD_ONSET_MARGIN_MS", 500) - 1

    async def test_an_onset_at_the_line_start_keeps_the_overlap_verdict(self):
        await self.merged_answer()
        self.assertNotIn(
            "overlap_bank_floor_newest_speech",
            self.categories("phone_interrupted_recovery"))
        self.assertIn("overlap_reask", self.categories("phone_turn_overlap"))
        self.assertEqual(self.client.committed_keys, ["intro"])


class TestFloorHeldTurnWithoutS01(_FloorRig):
    ENV = S01_OFF
    ONSET = T0 + 6000 + 2500

    async def test_s01_off_keeps_the_inherited_overlap_route(self):
        await self.merged_answer()
        self.assertNotIn(
            "overlap_bank_floor_newest_speech",
            self.categories("phone_interrupted_recovery"))
        self.assertIn("overlap_reask", self.categories("phone_turn_overlap"))


# â”€â”€ v4 backchannel spelling â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

V4_ON = {"PHONE_M036_BUNDLE": "on", "PHONE_SAARAS_V4": "on"}


class TestV4BackchannelSpelling(unittest.TestCase):
    SPELLINGS = ("Mm-hmm.", "Mm hmm.", "Mhm.", "mm-hmm, mm-hmm.", "Mmhmm")
    #: What v3 wrote for the same sound (constant_backchannels, today's arm).
    V3_EQUIVALENT = {"Mm-hmm.": "Hmm.", "Mm hmm.": "Hmm.", "Mhm.": "Hmm.",
                     "mm-hmm, mm-hmm.": "Hmm hmm", "Mmhmm": "Hmm"}

    def test_v4_spellings_are_the_v3_filler_with_s03_on(self):
        with patch.dict(os.environ, V4_ON):
            self.assertEqual(phone.candidate_turn_route("Hmm hmm"), "hesitation")
            for text in self.SPELLINGS:
                with self.subTest(text=text):
                    v3 = self.V3_EQUIVALENT[text]
                    self.assertEqual(phone.candidate_turn_route(text), "hesitation")
                    self.assertEqual(phone.candidate_turn_route(text), phone.candidate_turn_route(v3))
                    self.assertEqual(
                        phone.phone_turn_substance(text), phone.phone_turn_substance(v3))

    def test_answers_with_a_backchannel_stay_answers(self):
        with patch.dict(os.environ, V4_ON):
            for text in ("Mm-hmm. 30 days.", "Yes, okay, mm-hmm.", "Mm-hmm, I have.",
                         "I managed operations for 5 years.", "Hmmm, Mumbai."):
                with self.subTest(text=text):
                    self.assertIsNone(phone.candidate_turn_route(text))
                    self.assertEqual(
                        phone.phone_turn_substance(text), phone.PHONE_SUBSTANCE_SUBSTANTIVE)

    def test_off_is_unchanged(self):
        for env in ({"PHONE_M036_BUNDLE": "off", "PHONE_SAARAS_V4": "on"},
                    {"PHONE_M036_BUNDLE": "on", "PHONE_SAARAS_V4": "off"}):
            with self.subTest(env=env), patch.dict(os.environ, env):
                for text in self.SPELLINGS:
                    self.assertEqual(phone.phone_v4_backchannel_spelling(text), text)
                    self.assertIsNone(phone.candidate_turn_route(text))


# â”€â”€ v4 silence runs â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

RATE = 22050
FRAME = 441  # 20 ms


def _frame(peak):
    samples = [0] * FRAME
    samples[FRAME // 2] = peak
    return types.SimpleNamespace(
        data=memoryview(struct.pack("<%dh" % FRAME, *samples)),
        sample_rate=RATE, samples_per_channel=FRAME, num_channels=1)


def _speech(seconds):
    return [_frame(9000) for _ in range(int(round(seconds / 0.02)))]


def _silence(seconds, peak=2):
    return [_frame(peak) for _ in range(int(round(seconds / 0.02)))]


def _seconds(frames):
    return round(sum(f.samples_per_channel / f.sample_rate for f in frames), 2)


def _through(trimmer, frames):
    out = []
    for frame in frames:
        out += trimmer.admit(frame)
    return out


class TestSilenceRunTrimmer(unittest.TestCase):
    def test_69f553db_shape_keeps_one_second_of_a_32_second_silence(self):
        trimmer = phone_tts.SilenceRunTrimmer()
        frames = _speech(1.9) + _silence(32.0) + _speech(4.0)
        kept = _through(trimmer, frames) + trimmer.release()
        self.assertEqual(_seconds(kept), 6.9)
        self.assertEqual(trimmer.runs_trimmed, 1)
        self.assertAlmostEqual(trimmer.trimmed, 31.0, places=1)
        self.assertEqual(trimmer.runs_released, 0)

    def test_natural_pauses_are_untouched(self):
        trimmer = phone_tts.SilenceRunTrimmer()
        frames = []
        for _ in range(5):
            frames += _speech(1.2) + _silence(0.6, peak=40)
        kept = _through(trimmer, frames) + trimmer.release()
        self.assertEqual(len(kept), len(frames))
        self.assertTrue(all(a is b for a, b in zip(kept, frames)))
        self.assertEqual(trimmer.runs_trimmed, 0)

    def test_a_run_no_speech_follows_is_released_unchanged(self):
        # Review finding 3: the words never came. Every silent frame plays,
        # exactly as before the trimmer, so the S02 bound still sees a stall.
        trimmer = phone_tts.SilenceRunTrimmer()
        frames = _speech(0.4) + _silence(20.0)
        during = _through(trimmer, frames)
        self.assertEqual(_seconds(during), 1.4)
        kept = during + trimmer.release()
        self.assertEqual(len(kept), len(frames))
        self.assertTrue(all(a is b for a, b in zip(kept, frames)))
        self.assertEqual((trimmer.runs_trimmed, trimmer.runs_released), (0, 1))

    def test_an_unreadable_frame_is_kept(self):
        trimmer = phone_tts.SilenceRunTrimmer()
        frame = types.SimpleNamespace(data=None)
        self.assertEqual(trimmer.admit(frame), [frame])


def _tts_agent(frames):
    class BaseAgent:
        def __init__(self, instructions=""):
            self.instructions = instructions
            self.chat_ctx = types.SimpleNamespace(items=[])

        async def tts_node(self, text, model_settings):
            async for _chunk in text:
                pass
            for frame in frames:
                yield frame

    return phone.phone_agent_class(BaseAgent)(
        "sys", client=overlap.fixtures.FakeEventClient(),
        attempt_id=overlap.fixtures._ATTEMPT_ID, say=AsyncMock(),
        on_user_turn=lambda *a, **k: None, native_turns=True,
    )


class TestTtsNodeSilenceRuns(unittest.IsolatedAsyncioTestCase):
    async def spoken(self, env):
        frames = _speech(0.4) + _silence(20.0) + _speech(3.0)
        agent = _tts_agent(frames)

        async def src():
            yield "Ah, my mistake, please go ahead. I'm listening."

        with patch.dict(phone.os.environ, env):
            out = [f async for f in agent.tts_node(src(), None)]
        return frames, out

    async def test_s10_on_drops_the_long_silence(self):
        frames, out = await self.spoken({"PHONE_M036_BUNDLE": "on", "PHONE_BULBUL_V4": "on",
                                         "PHONE_TTS_FLUSH_MIN_CHARS": "0"})
        self.assertLess(_seconds(out), 5.0)
        self.assertEqual(_seconds(out), round(0.4 + 1.0 + 3.0, 2))

    async def test_off_passes_every_frame_through(self):
        for env in ({"PHONE_M036_BUNDLE": "on", "PHONE_BULBUL_V4": "off"},
                    {"PHONE_M036_BUNDLE": "off", "PHONE_BULBUL_V4": "on"}):
            with self.subTest(env=env):
                frames, out = await self.spoken(dict(env, PHONE_TTS_FLUSH_MIN_CHARS="0"))
                self.assertEqual(len(out), len(frames))
                self.assertTrue(all(a is b for a, b in zip(out, frames)))


def _scripted_tts_agent(calls):
    """A phone agent whose parent tts_node returns the next scripted frame
    list per synthesis call (the production first-fragment path makes two)."""
    seen = []

    class BaseAgent:
        def __init__(self, instructions=""):
            self.instructions = instructions
            self.chat_ctx = types.SimpleNamespace(items=[])

        async def tts_node(self, text, model_settings):
            chunks = [c async for c in text]
            seen.append("".join(chunks))
            for frame in calls[len(seen) - 1]:
                yield frame

    agent = phone.phone_agent_class(BaseAgent)(
        "sys", client=overlap.fixtures.FakeEventClient(),
        attempt_id=overlap.fixtures._ATTEMPT_ID, say=AsyncMock(),
        on_user_turn=lambda *a, **k: None, native_turns=True)
    return agent, seen


class TestTtsNodeFirstFragmentPath(unittest.IsolatedAsyncioTestCase):
    """The deployed path (PHONE_TTS_FLUSH_MIN_CHARS > 0): the first clause is
    its own synthesis, the rest a second one. In all four v4 silence lines the
    silence followed exactly that first fragment."""

    ENV = {"PHONE_M036_BUNDLE": "on", "PHONE_BULBUL_V4": "on", "PHONE_TTS_FLUSH_MIN_CHARS": "12"}

    async def line(self, calls, parts, env=None):
        agent, seen = _scripted_tts_agent(calls)

        async def src():
            for part in parts:
                yield part

        log = []
        with patch.dict(phone.os.environ, env or self.ENV), \
                patch.object(phone._log, "warn",
                             side_effect=lambda *a, **k: log.append(k.get("error_category"))):
            out = [f async for f in agent.tts_node(src(), None)]
        return out, seen, log

    async def test_the_first_fragment_silence_is_trimmed_when_the_body_plays(self):
        calls = [_speech(0.4) + _silence(20.0), _speech(3.0)]
        out, seen, log = await self.line(
            calls, ["Ah, ", "my mistake, please go ahead. I'm listening."])
        self.assertEqual(len(seen), 2)
        self.assertEqual(_seconds(out), 4.4)
        self.assertIn("silence_run_trimmed", log)

    async def test_a_line_whose_words_never_follow_is_not_shortened(self):
        # The reviewer's proof case: 20 s of silence after "Ah," and the body's
        # synthesis is silence too. Before this fix it played 1.4 s and looked
        # complete; now every frame plays, so the S02 bound reports the stall.
        calls = [_speech(0.4) + _silence(20.0), _silence(3.0)]
        out, seen, log = await self.line(
            calls, ["Ah, ", "this call is recorded so the hiring team can review it."])
        flat = [f for call in calls for f in call]
        self.assertEqual(len(out), len(flat))
        self.assertTrue(all(a is b for a, b in zip(out, flat)))
        self.assertIn("silence_run_released", log)
        self.assertNotIn("silence_run_trimmed", log)

    async def padded_line(self, lead_silence=0.0, env=None, *, screening=True,
                          padding_frames=30000, body_voiced=True, parts=None):
        """The first clause's synthesis voices 0.4 s, then streams silence for
        as long as it is read (v4 padding); the body voices 3 s."""
        state = {"consumed": 0, "closed": False, "stopped": 0}
        seen = []

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions
                self.chat_ctx = types.SimpleNamespace(items=[])

            async def tts_node(self, text, model_settings):
                chunks = [c async for c in text]
                seen.append("".join(chunks))
                if len(seen) == 1:
                    try:
                        for frame in _silence(lead_silence) + _speech(0.4):
                            yield frame
                        for _ in range(padding_frames):  # default 600 s
                            state["consumed"] += 1
                            await asyncio.sleep(0)
                            yield _frame(2)
                    finally:
                        state["closed"] = True
                else:
                    for frame in (_speech(3.0) if body_voiced else _silence(3.0)):
                        yield frame

        agent = phone.phone_agent_class(BaseAgent)(
            "sys", client=overlap.fixtures.FakeEventClient(),
            attempt_id=overlap.fixtures._ATTEMPT_ID, say=AsyncMock(),
            on_user_turn=lambda *a, **k: None, native_turns=True)
        agent._screening_authorized = screening
        speech = types.SimpleNamespace(
            interrupt=lambda force=False: state.__setitem__("stopped", state["stopped"] + 1))
        agent.session = types.SimpleNamespace(current_speech=speech)

        async def src():
            for part in parts or ["Ah, my mistake, ", "go on, I'm listening."]:
                yield part

        log = []
        with patch.dict(phone.os.environ, env or self.ENV), \
                patch.object(phone._log, "warn",
                             side_effect=lambda *a, **k: log.append(k.get("error_category"))):
            out = await asyncio.wait_for(
                self._collect(agent.tts_node(src(), None)), timeout=30)
        return out, seen, state, log

    @staticmethod
    async def _collect(stream):
        return [f async for f in stream]

    async def test_first_fragment_padding_is_abandoned_and_the_body_starts(self):
        out, seen, state, log = await self.padded_line()
        self.assertEqual(len(seen), 2)
        self.assertEqual(_seconds(out), 4.4)  # 0.4 voiced + 1.0 kept + 3.0 body
        self.assertTrue(state["closed"])
        # Read only to the padding bound, not the 600 s of silence.
        self.assertLessEqual(state["consumed"] * 0.02, phone_tts.V4_FIRST_FRAGMENT_PADDING_SEC + 0.05)
        self.assertIn("first_fragment_padding_abandoned", log)
        self.assertIn("silence_run_trimmed", log)

    async def test_leading_silence_before_any_voice_is_never_abandoned(self):
        out, _, state, log = await self.padded_line(lead_silence=2.0)
        # Voice came after 2 s of silence: that silence is kept up to 1 s and
        # the rest held then dropped when the voice came; only the padding
        # AFTER the voice ends the read.
        self.assertIn("first_fragment_padding_abandoned", log)
        self.assertEqual(_seconds(out), round(1.0 + 0.4 + 1.0 + 3.0, 2))

    async def test_a_gate_line_keeps_reading_its_padding(self):
        # Pre-consent (disclosure, consent): no abandon; the held run is still
        # dropped when the body's speech follows.
        out, _, state, log = await self.padded_line(screening=False, padding_frames=250)
        self.assertEqual(state["consumed"], 250)
        self.assertNotIn("first_fragment_padding_abandoned", log)
        self.assertEqual(_seconds(out), 4.4)

    async def test_a_legal_line_keeps_reading_its_padding(self):
        # Fix integration 2 (F6): after consent a Legal / protected line (the
        # opt-out closing) keeps every frame of its first clause, so no word
        # after a long silent run inside it can ever be cut.
        head, _, tail = phone.PHONE_OPT_OUT_TEXT.partition(" ")
        out, _, state, log = await self.padded_line(
            padding_frames=250, parts=[head + " ", tail])
        self.assertEqual(state["consumed"], 250)
        self.assertNotIn("first_fragment_padding_abandoned", log)
        self.assertTrue(phone.phone_m036_protected_line(head))
        self.assertFalse(phone.phone_m036_protected_line("Ah, my mistake,"))

    async def test_an_abandoned_clause_whose_body_never_voices_is_stopped_as_cut(self):
        # Review finding 3 again: the words never came. The line must not end
        # early looking delivered; it is stopped as a cut line at once.
        out, _, state, log = await self.padded_line(body_voiced=False)
        self.assertIn("first_fragment_padding_abandoned", log)
        self.assertIn("first_fragment_body_unvoiced", log)
        self.assertEqual(state["stopped"], 1)

    async def test_off_is_frame_for_frame(self):
        calls = [_speech(0.4) + _silence(20.0), _speech(3.0)]
        flat = [f for call in calls for f in call]
        for env in ({"PHONE_M036_BUNDLE": "on", "PHONE_BULBUL_V4": "off"},
                    {"PHONE_M036_BUNDLE": "off", "PHONE_BULBUL_V4": "on"}):
            with self.subTest(env=env):
                out, _, log = await self.line(
                    [list(c) for c in calls], ["Ah, ", "my mistake, please go ahead."],
                    env=dict(env, PHONE_TTS_FLUSH_MIN_CHARS="12"))
                self.assertEqual(len(out), len(flat))
                self.assertTrue(all(a is b for a, b in zip(out, flat)))
                self.assertEqual(log, [])


# â”€â”€ fixed withdrawal / opt-out copy (S15) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

from tests import test_phone_midcall_opt_out as optout  # noqa: E402

S15_ON = {"PHONE_M036_BUNDLE": "on", "PHONE_DELIVERED_QNA_CLOSE": "on"}


class _WithdrawalCase(optout._OrchestratorCase):
    ENV: dict = {}

    async def asyncSetUp(self):
        await super().asyncSetUp()
        env = patch.dict(os.environ, self.ENV)
        env.start()
        self.addCleanup(env.stop)

    async def schedule_954eff72(self):
        """A decline, then two replies the confirm classifier cannot read
        (the rig caller cannot answer a confirm), as on 954eff72."""
        c = await optout._make_coordinator()
        armed = []
        _, _ = await self._turn(c, "I'm not interested in this role.")
        armed.append(c.agent._m036_fixed_reply)
        _, _ = await self._turn(c, "Yes.")
        armed.append(c.agent._m036_fixed_reply)
        _, _ = await self._turn(c, "Okay.")
        armed.append(c.agent._m036_fixed_reply)
        await self._deliver_and_finish(c)
        return c, armed


class TestWithdrawalLinesAreFixedCopyWithS15(_WithdrawalCase):
    ENV = S15_ON

    async def test_each_c7_line_is_armed_word_for_word(self):
        c, armed = await self.schedule_954eff72()
        self.assertEqual(armed, [
            phone.PHONE_WITHDRAWAL_CONFIRM_TEXT,
            phone.PHONE_WITHDRAWAL_CONFIRM_REASK_TEXT,
            phone.PHONE_OPT_OUT_TEXT,
        ])
        self._assert_opted_out(c)


class TestWithdrawalLinesWithoutS15(_WithdrawalCase):
    async def test_off_arms_nothing(self):
        for env in ({}, {"PHONE_M036_BUNDLE": "on", "PHONE_DELIVERED_QNA_CLOSE": "off"},
                    {"PHONE_M036_BUNDLE": "off", "PHONE_DELIVERED_QNA_CLOSE": "on"}):
            with self.subTest(env=env), patch.dict(os.environ, env):
                c, armed = await self.schedule_954eff72()
                self.assertEqual(armed, [None, None, None])
                self._assert_opted_out(c)


def _llm_agent(model_calls):
    class BaseAgent:
        def __init__(self, instructions=""):
            self.instructions = instructions
            self.chat_ctx = types.SimpleNamespace(items=[])

        async def llm_node(self, chat_ctx, tools, model_settings):
            model_calls.append(chat_ctx)
            yield "Understood. I'll end the call here. Thank you for your time, and take care."

    agent = phone.phone_agent_class(BaseAgent)(
        "sys", client=overlap.fixtures.FakeEventClient(),
        attempt_id=overlap.fixtures._ATTEMPT_ID, say=AsyncMock(),
        on_user_turn=lambda *a, **k: None, native_turns=True)
    agent._screening_authorized = True
    return agent


def _ctx(*instructions):
    items = [{"role": "system", "content": "sys"}, {"role": "user", "content": "Okay."}]
    items += [{"role": "developer", "content": text} for text in instructions]
    return types.SimpleNamespace(items=items, copy=lambda: _ctx(*instructions))


class TestFixedLineStreamsWithoutTheModel(unittest.IsolatedAsyncioTestCase):
    SAY = ("Say this to the candidate, in these words, and nothing else. Do NOT "
           "ask a screening question and do NOT add anything:\n")

    async def reply(self, agent, ctx):
        out = []
        async for chunk in agent.llm_node(ctx, [], types.SimpleNamespace(tool_choice=None)):
            out.append(chunk if isinstance(chunk, str) else "")
        return "".join(out)

    async def test_the_armed_reask_is_spoken_verbatim_with_no_model_call(self):
        calls = []
        agent = _llm_agent(calls)
        line = phone.PHONE_WITHDRAWAL_CONFIRM_REASK_TEXT
        agent.arm_m036_fixed_reply(line)
        text = await self.reply(agent, _ctx(self.SAY + line))
        self.assertEqual(text, line)
        self.assertEqual(calls, [])
        self.assertIsNone(agent._m036_fixed_reply)  # used once

    async def test_a_reply_for_another_instruction_drops_the_arm(self):
        calls = []
        agent = _llm_agent(calls)
        agent.arm_m036_fixed_reply(phone.PHONE_OPT_OUT_TEXT)
        await self.reply(agent, _ctx("Ask the next question."))
        self.assertEqual(len(calls), 1)
        self.assertIsNone(agent._m036_fixed_reply)


class TestV4BackchannelApostrophe(unittest.TestCase):
    def test_a_contraction_before_hmm_is_untouched(self):
        # Review finding 10: "I'm hmm" became "I'hmm" (the leading \b
        # matched after the apostrophe).
        with patch.dict(os.environ, V4_ON):
            for text in ("I'm hmm not sure", "I'm hmmm, Mumbai."):
                with self.subTest(text=text):
                    self.assertEqual(phone.phone_v4_backchannel_spelling(text), text)
            self.assertEqual(phone.phone_v4_backchannel_spelling("Mm-hmm. 30 days."), "hmm. 30 days.")


if __name__ == "__main__":
    unittest.main()
