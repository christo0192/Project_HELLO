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


# ── held-bank floor ─────────────────────────────────────────────────────────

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
    def make(self, *, active=True, max_delay=2.0, base=0.3):
        self.applied = []
        self.speaking = {"value": False}
        self.loop = _Loop()
        self.log = []
        floor = endpointing_phase.HeldBankFloor(
            apply_min=self.applied.append,
            base_min=lambda: base,
            max_delay=lambda: max_delay,
            active=lambda: active,
            speaking=lambda: self.speaking["value"],
            call_later=self.loop.call_later,
            log=lambda *a, **k: self.log.append(k.get("error_category")),
        )
        return floor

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
            speaking=lambda: False, call_later=_Loop().call_later,
        )
        floor.on_final()
        floor._check(floor._final_seq, floor._turn_seq)
        floor.on_turn()
        self.assertIn("apply_failed", floor.counts)


class _FakeSession:
    def __init__(self):
        self.mins = []
        self.handlers = {}

    def update_options(self, *, endpointing_opts):
        self.mins.append(endpointing_opts["min_delay"])

    def on(self, name, fn):
        self.handlers.setdefault(name, []).append(fn)

    def off(self, name, fn):
        self.handlers[name].remove(fn)

    def emit_final(self, text):
        for fn in list(self.handlers.get("user_input_transcribed", [])):
            fn(types.SimpleNamespace(is_final=True, transcript=text))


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
        session.emit_final("Yes, okay.")  # banked: no commit follows
        await asyncio.sleep(endpointing_phase.HELD_CHECK_SEC + 0.2)
        self.assertEqual(session.mins, [0.8, 1.5])
        session.emit_final("I managed operations for five years.")
        self.assertEqual(session.mins, [0.8, 1.5, 0.8])
        floor.close()
        self.assertEqual(session.handlers["user_input_transcribed"], [])
        self.assertIsNone(agent._endpointing_phase._floor)

    def test_reader_is_off_without_master_or_child(self):
        for env in ({}, {"PHONE_INTERRUPTED_CREDIT_GUARD": "on"}, S01_OFF):
            with self.subTest(env=env), patch.dict(os.environ, {}, clear=True):
                os.environ.update(env)
                self.assertFalse(phone.phone_interrupted_credit_guard_enabled())


# ── overlap ask bound ───────────────────────────────────────────────────────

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


class TestOverlapAskBoundedUnderS01(_LagRig):
    ENV = S01_ON

    async def test_a_lagged_answer_is_credited_after_one_capped_ask(self):
        await self.lagged_rounds(6)
        overlap_cats = self.categories("phone_turn_overlap")
        self.assertLessEqual(overlap_cats.count("overlap_ask_capped"), 1)
        self.assertIn("overlap_ask_bounded", overlap_cats)
        self.assertEqual(self.client.committed_keys[:2], ["intro", "role"])


class TestOverlapAskUnchangedWithoutS01(_LagRig):
    ENV = S01_OFF

    async def test_without_s01_the_inherited_router_is_unchanged(self):
        await self.lagged_rounds(4)
        self.assertNotIn("overlap_ask_bounded", self.categories("phone_turn_overlap"))


# ── v4 backchannel spelling ─────────────────────────────────────────────────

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


# ── v4 silence runs ─────────────────────────────────────────────────────────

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


class TestSilenceRunTrimmer(unittest.TestCase):
    def test_69f553db_shape_keeps_one_second_of_a_32_second_silence(self):
        trimmer = phone_tts.SilenceRunTrimmer()
        frames = _speech(1.9) + _silence(32.0) + _speech(4.0)
        kept = [f for f in frames if trimmer.keep(f)]
        self.assertEqual(_seconds(kept), 6.9)
        self.assertEqual(trimmer.runs_trimmed, 1)
        self.assertAlmostEqual(trimmer.trimmed, 31.0, places=1)

    def test_natural_pauses_are_untouched(self):
        trimmer = phone_tts.SilenceRunTrimmer()
        frames = []
        for _ in range(5):
            frames += _speech(1.2) + _silence(0.6, peak=40)
        kept = [f for f in frames if trimmer.keep(f)]
        self.assertEqual(len(kept), len(frames))
        self.assertEqual(trimmer.runs_trimmed, 0)

    def test_an_unreadable_frame_is_kept(self):
        trimmer = phone_tts.SilenceRunTrimmer()
        self.assertTrue(trimmer.keep(types.SimpleNamespace(data=None)))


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


if __name__ == "__main__":
    unittest.main()
