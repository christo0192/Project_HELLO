"""Independent tests of slice 1, "Lexy tells the truth about the camera" (``R1_LEXY_SIGHT``).

Written from the build brief and the public behaviour, not from the builder's own tests: the
presence packet (every field, the sender, the order, the size and the bytes), staleness on an
injected clock, the camera-question detector both ways, the output guard's truth table, the
isolation of sight rewrites from every scoring path, the mock-call step-out (happy path, a late,
failed or rejected sentence, a talk-over, a second question, the first turn, an end mid-way),
the switch off / on-but-inactive paths, phone isolation and packaging.

Sessions run the real ``R1Interview`` over the fakes of ``test_r1_core`` through
``test_r1_meet_media.MediaSim`` (no SDK, no model, no network).
"""
from __future__ import annotations

import ast
import asyncio
import json
import os
import re
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_lexy_sight  # noqa: E402
from r1_guard import GuardContext, StreamGuard  # noqa: E402
from r1_lexy_sight import (  # noqa: E402
    SIGHT_GAP_LOG_SECONDS,
    SIGHT_MAX_PACKET_BYTES,
    SIGHT_STALE_SECONDS,
    SIGHT_TOPIC,
    STEP_OUT_FIXED,
    TRUTH,
    UNKNOWN_STATE,
    PresenceReceiver,
    SightGuard,
    SightState,
    facts_block,
    is_camera_question,
    parse_presence,
    sight_check,
    sight_enabled,
    step_out_messages,
    truth_sentence,
)
from r1_phases import R1Phase  # noqa: E402
from r1_tts import INTERVIEWER, LEARNER  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
    capture_r1_logs,
    error_types,
)
from tests.test_r1_meet_media import MEET_IDENTITY, MediaSim  # noqa: E402

FIELDS = {"v", "kind", "epoch", "seq", "face", "faces", "video", "why", "absent_ms"}


def body(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "v": 1, "kind": "presence", "epoch": 1, "seq": 1, "face": "present", "faces": 1,
        "video": "on", "why": "ok", "absent_ms": 0,
    }
    base.update(changes)
    return base


def raw(**changes: Any) -> bytes:
    return json.dumps(body(**changes)).encode("utf-8")


class Clock:
    def __init__(self) -> None:
        self.value = 1000.0

    def __call__(self) -> float:
        return self.value


def sight_logs(lines: list[dict]) -> list[dict]:
    return [line for line in lines if str(line.get("error_type", "")).startswith("r1_lexy")]


# ======================================================================================= packets


class TestPacketFields(unittest.TestCase):
    """Every field's bounds and types (``parse_presence``)."""

    def accepted(self, data: Any) -> bool:
        return parse_presence(data) is not None

    def test_the_reference_packet_and_every_buffer_type_are_accepted(self) -> None:
        self.assertEqual(parse_presence(raw()), (1, 1, SightState("present", 1, "on", "ok")))
        self.assertTrue(self.accepted(bytearray(raw())))
        self.assertTrue(self.accepted(memoryview(raw())))

    def test_integer_bounds(self) -> None:
        cases = {
            "epoch": ((1, 1_000_000), (0, -1, 1_000_001)),
            "seq": ((1, 2_000_000_000), (0, -5, 2_000_000_001)),
            "faces": ((0, 1, 2, 32), (-1, 33, 1000)),
            "absent_ms": ((0, 1400, 86_400_000), (-1, 86_400_001)),
        }
        for name, (good, bad) in cases.items():
            for value in good:
                with self.subTest(field=name, value=value):
                    self.assertTrue(self.accepted(raw(**{name: value})))
            for value in bad:
                with self.subTest(field=name, value=value):
                    self.assertFalse(self.accepted(raw(**{name: value})))

    def test_integer_fields_refuse_every_other_type(self) -> None:
        for name in ("epoch", "seq", "faces", "absent_ms"):
            for value in (1.0, 1.5, "1", True, False, None, [1], {"n": 1}):
                with self.subTest(field=name, value=value):
                    self.assertFalse(self.accepted(raw(**{name: value})))

    def test_closed_words(self) -> None:
        words = {
            "face": (("present", "absent", "unknown"), ("Present", "PRESENT", "maybe", "", None, 1, ["present"])),
            "video": (("on", "stalled", "unknown"), ("off", "ON", "", None, True)),
            "why": (("ok", "speaker_view", "lag", "stalled"), ("camera", "OK", "", None, 0)),
            "kind": (("presence",), ("Presence", "integrity", "", None)),
        }
        for name, (good, bad) in words.items():
            for value in good:
                with self.subTest(field=name, value=value):
                    self.assertTrue(self.accepted(raw(**{name: value})))
            for value in bad:
                with self.subTest(field=name, value=value):
                    self.assertFalse(self.accepted(raw(**{name: value})))

    def test_the_version_is_pinned(self) -> None:
        for value in (0, 2, "1", None, [1]):
            with self.subTest(v=value):
                self.assertFalse(self.accepted(raw(v=value)))

    def test_a_missing_field_is_refused(self) -> None:
        for name in sorted(FIELDS):
            payload = body()
            payload.pop(name)
            with self.subTest(missing=name):
                self.assertFalse(self.accepted(json.dumps(payload).encode()))

    def test_bad_bytes_never_raise(self) -> None:
        for data in (
            b"", b"not json", b"{", b"null", b"[]", b"1", b'"presence"', b"\xff\xfe\xfd",
            "é".encode("latin-1"), raw()[:-1], b"{" * 300 + b"}" * 200,
            b"[" * 255 + b"]" * 255, b'{"v": NaN}', b'{"v": Infinity}',
        ):
            with self.subTest(data=data[:20]):
                self.assertIsNone(parse_presence(data))

    def test_anything_but_bytes_is_refused(self) -> None:
        for data in (None, raw().decode(), body(), 1, 1.0, [raw()], object()):
            with self.subTest(kind=type(data).__name__):
                self.assertIsNone(parse_presence(data))

    def test_the_size_limit_counts_bytes(self) -> None:
        payload = raw()
        padded_ok = payload[:-1] + b" " * (SIGHT_MAX_PACKET_BYTES - len(payload)) + b"}"
        self.assertEqual(len(padded_ok), SIGHT_MAX_PACKET_BYTES)
        self.assertTrue(self.accepted(padded_ok))
        padded_over = payload[:-1] + b" " * (SIGHT_MAX_PACKET_BYTES - len(payload) + 1) + b"}"
        self.assertEqual(len(padded_over), SIGHT_MAX_PACKET_BYTES + 1)
        self.assertFalse(self.accepted(padded_over))
        self.assertFalse(self.accepted(b"x" * 100_000))

    def test_the_state_key_reads_face_first_then_video(self) -> None:
        cases = [
            (("present", 1, "on"), "present"),
            (("present", 2, "on"), "present"),
            (("absent", 0, "on"), "absent"),
            (("unknown", 0, "stalled"), "stalled"),
            (("unknown", 0, "unknown"), "unknown"),
            (("unknown", 0, "on"), "unknown"),
        ]
        for (face, faces, video), key in cases:
            with self.subTest(face=face, video=video):
                self.assertEqual(SightState(face, faces, video, "ok").key, key)
        self.assertEqual(truth_sentence(None), TRUTH["unknown"])
        self.assertEqual(UNKNOWN_STATE.key, "unknown")


class TestReceiverOrder(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.rx = PresenceReceiver(self.clock)

    def test_backwards_repeat_and_jump_within_an_epoch(self) -> None:
        self.assertEqual(self.rx.accept(raw(seq=10))[0], "first")
        self.assertEqual(self.rx.accept(raw(seq=10, face="absent", faces=0))[0], "order")  # repeat
        self.assertEqual(self.rx.accept(raw(seq=9, face="absent", faces=0))[0], "order")  # backwards
        self.assertEqual(self.rx.current().face, "present")
        self.assertEqual(self.rx.accept(raw(seq=500, face="absent", faces=0))[0], "change")  # a jump
        self.assertEqual(self.rx.current().face, "absent")
        self.assertEqual(self.rx.accepted, 2)
        self.assertEqual(self.rx.rejected, 2)

    def test_a_new_epoch_restarts_seq_and_an_old_epoch_never_wins_again(self) -> None:
        self.rx.accept(raw(epoch=3, seq=900))
        self.assertEqual(self.rx.accept(raw(epoch=4, seq=1, face="absent", faces=0))[0], "change")
        self.assertEqual(self.rx.accept(raw(epoch=3, seq=901))[0], "order")  # the stale socket
        self.assertEqual(self.rx.accept(raw(epoch=4, seq=2, face="absent", faces=0))[0], "same")
        self.assertEqual(self.rx.current().face, "absent")

    def test_a_refused_packet_changes_nothing(self) -> None:
        self.rx.accept(raw(seq=5))
        before = self.rx.current()
        for data in (raw(seq=6, face="nope"), b"junk", raw(seq=4, face="absent", faces=0)):
            self.rx.accept(data)
        self.assertEqual(self.rx.current(), before)
        # A refused packet does not burn the sequence: seq 6 is still accepted afterwards.
        self.assertEqual(self.rx.accept(raw(seq=6, face="absent", faces=0))[0], "change")

    def test_the_receive_time_is_its_own(self) -> None:
        self.rx.accept(raw(seq=1, absent_ms=86_400_000))  # absent_ms is a duration, never a clock
        self.clock.value += SIGHT_STALE_SECONDS - 0.5
        self.assertEqual(self.rx.current().key, "present")


class TestStaleness(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.rx = PresenceReceiver(self.clock)

    def test_the_limit_is_twelve_seconds_after_the_last_packet(self) -> None:
        self.rx.accept(raw())
        self.clock.value += SIGHT_STALE_SECONDS
        self.assertEqual(self.rx.current().key, "present")
        self.clock.value += 0.01
        self.assertEqual(self.rx.current(), UNKNOWN_STATE)

    def test_a_heartbeat_every_five_seconds_keeps_it_fresh_for_an_hour(self) -> None:
        seq = 1
        self.rx.accept(raw(seq=seq, face="absent", faces=0))
        for _ in range(720):
            self.clock.value += 5.0
            seq += 1
            outcome = self.rx.accept(raw(seq=seq, face="absent", faces=0))[0]
            self.assertEqual(outcome, "same")
            self.assertEqual(self.rx.current().key, "absent")
            self.assertFalse(self.rx.take_stale_note())

    def test_a_stale_state_is_noted_once_per_silence(self) -> None:
        self.rx.accept(raw())
        self.assertFalse(self.rx.take_stale_note())
        self.clock.value += 30
        self.assertTrue(self.rx.take_stale_note())
        for _ in range(10):
            self.assertFalse(self.rx.take_stale_note())
        self.rx.accept(raw(seq=2))
        self.assertFalse(self.rx.take_stale_note())
        self.clock.value += 13
        self.assertTrue(self.rx.take_stale_note())  # a second silence is a second note

    def test_the_receive_gap_is_reported_with_the_packet(self) -> None:
        self.rx.accept(raw(seq=1))
        self.clock.value += 8.25
        outcome, previous, gap = self.rx.accept(raw(seq=2))
        self.assertEqual((outcome, gap), ("same", 8.25))
        self.assertEqual(previous, SightState("present", 1, "on", "ok"))

    def test_before_the_first_packet_there_is_no_state_at_all(self) -> None:
        self.clock.value += 100
        self.assertIsNone(self.rx.current())
        self.assertFalse(self.rx.take_stale_note())
        self.assertFalse(self.rx.active)


# ======================================================================================= detector


class TestTheCameraQuestion(unittest.TestCase):
    ASKS = [
        "Can you see me?",
        "can you see me",
        "Can you see me now?",
        "Can you see me clearly?",
        "Can you see me properly?",
        "Can you see me okay?",
        "Can you see me or not?",
        "Can you even see me?",
        "Can you actually see me?",
        "Could you see me?",
        "Do you see me?",
        "Do you see me on the screen?",
        "Are you able to see me?",
        "are you able to see me",
        "Are you able to see me, Lexy?",
        "Are you seeing me?",
        "Are you seeing my video?",
        "Are you able to see my video?",
        "Are you able to see my face clearly?",
        "Can you see my face?",
        "can you see my face",
        "Can you see my camera?",
        "Can you see my video?",
        "You can see me, right?",
        "You can see me?",
        "Is my camera on?",
        "Is my camera working?",
        "Is my camera visible?",
        "Is my video on?",
        "is my video on",
        "Is my video working?",
        "Is my face visible?",
        "Is my face showing?",
        "Is my camera on or off?",
        "Am I visible?",
        "am I visible",
        "Am I visible to you?",
        "Am I on camera?",
        "Am I on screen?",
        "Am I in frame?",
        "Am I in the frame?",
        "Am I in view?",
        "Lexy, can you see me?",
        "Lexy, is the camera working on your side?",
        "Lexy is my camera on?",
        "Hello Lexy, am I visible?",
        "Hello? Can you see me now?",
        "Sorry, one second. Can you see me?",
        "Ma'am, can you see me?",
        "My camera is on, can you see me?",
        "Can you seem me?",
        "Can you sea me?",
    ]
    NOT_ASKS = [
        "can you see my point",
        "Can you see my point?",
        "do you see what I mean",
        "Do you see what I mean?",
        "let me see",
        "Let me see.",
        "see you tomorrow",
        "See you tomorrow.",
        "as you can see from my experience",
        "As you can see from my experience, I have handled targets every quarter.",
        "I see.",
        "I see what you mean.",
        "You'll see.",
        "You will see the difference.",
        "Can you see the value here?",
        "Can you see how this helps your career?",
        "Can you see yourself joining this program?",
        "Do you see yourself in a data role?",
        "Can you see why this matters?",
        "Can you see the difference it makes?",
        "Do you see the benefit?",
        "Can you see my screen?",
        "Can you see the slides?",
        "Can you see the brochure I shared?",
        "Can you see the link in the chat?",
        "Can you see me as your mentor?",
        "Can you see me helping you get a job?",
        "Can you see me, Priya?",
        "Can you see me, Meera?",
        "Would you like to see the curriculum?",
        "See, the thing is, it is worth the money.",
        "Is my explanation clear?",
        "Am I making sense?",
        "Am I clear?",
        "Did you see my video?",
        "Have you seen my video resume?",
        "Can you see my experience fits?",
        "Can you picture yourself in a new job?",
        "Watch the demo video and tell me what you think.",
        "You can see the results on our website, right?",
        "I can see why that matters to you.",
        "",
        "   ",
    ]
    # The learner-role sentences a candidate says to the learner in the mock call.
    IN_ROLE = [
        "Hi, am I speaking with Meera?",
        "Can you see the value of upskilling now?",
        "Do you see how this fits your goals?",
        "Let me see if I can find a slot for you.",
        "As you can see, the batch starts next month.",
        "See you on the demo call tomorrow then.",
        "Can you see yourself as a data analyst in a year?",
        "Do you see my point about the EMI option?",
        "So can you see why people choose us?",
    ]

    def test_true_positives(self) -> None:
        for text in self.ASKS:
            with self.subTest(text=text):
                self.assertTrue(is_camera_question(text))

    def test_true_negatives(self) -> None:
        for text in self.NOT_ASKS + self.IN_ROLE:
            with self.subTest(text=text):
                self.assertFalse(is_camera_question(text))

    def test_a_long_clause_is_not_a_camera_question(self) -> None:
        self.assertFalse(is_camera_question(
            "Can you see me on that course with my background and my two kids and the job and the commute?"
        ))

    def test_curly_quotes_and_odd_spacing(self) -> None:
        self.assertTrue(is_camera_question("Lexy,\n  can   you   see   me?"))
        self.assertFalse(is_camera_question("I can’t see why not."))

    def test_never_raises_on_odd_text(self) -> None:
        for text in ("?", "....", "can you see", "see me", "a" * 10_000, "can you see me? " * 500, "क्या"):
            with self.subTest(text=text[:20]):
                self.assertIn(is_camera_question(text), (True, False))


# ======================================================================================= guard truth


STATES = ("present", "absent", "stalled", "unknown")


class TestTheTruthTable(unittest.TestCase):
    def test_audio_only_never_survives_in_any_state_or_turn(self) -> None:
        sentences = (
            "This is an audio-only call.", "We're audio only here.", "I'm on audio only.",
            "It's audio only on my side.", "This interview is audio only.", "I only have your audio.",
            "I only get audio from you.", "I only hear your audio.", "It's just audio on my side.",
            "I just have the audio.", "It's a voice-only interview.", "This is just an audio call.",
            "It's an audio call, so no video.", "AUDIO ONLY, sorry.",
        )
        for key in STATES:
            for camera_turn in (True, False):
                for sentence in sentences:
                    with self.subTest(state=key, camera_turn=camera_turn, sentence=sentence):
                        self.assertEqual(sight_check(sentence, SightGuard(key, camera_turn)), ("replace", "audio_only"))

    def test_positive_claims_stay_only_when_present_on_a_camera_turn(self) -> None:
        sentences = ("Yes, I can see you.", "I can see you clearly.", "I see you fine.", "Your camera is on.",
                     "Your video is working.", "You're on camera.", "You are visible.", "I can see your face now.")
        for sentence in sentences:
            with self.subTest(sentence=sentence):
                self.assertEqual(sight_check(sentence, SightGuard("present", True)), ("keep", ""))
                for key in ("absent", "stalled", "unknown"):
                    self.assertEqual(sight_check(sentence, SightGuard(key, True)), ("replace", "claim_contradicts"), key)
                for key in STATES:
                    self.assertEqual(sight_check(sentence, SightGuard(key, False)), ("replace", "claim_unprompted"), key)

    def test_negative_claims_stay_only_when_absent_or_stalled_on_a_camera_turn(self) -> None:
        sentences = ("I can't see you.", "I cannot see your face.", "I can't see you right now.",
                     "I am not able to see you.", "I don't see your video.", "Your camera is off.",
                     "Your video is frozen.", "You're not on camera.", "You're out of frame.",
                     "Your camera's not working.")
        for sentence in sentences:
            with self.subTest(sentence=sentence):
                for key in ("absent", "stalled"):
                    self.assertEqual(sight_check(sentence, SightGuard(key, True)), ("keep", ""), key)
                for key in ("present", "unknown"):
                    self.assertEqual(sight_check(sentence, SightGuard(key, True)), ("replace", "claim_contradicts"), key)
                for key in STATES:
                    self.assertEqual(sight_check(sentence, SightGuard(key, False)), ("replace", "claim_unprompted"), key)

    def test_a_mixed_claim_is_replaced(self) -> None:
        for key in STATES:
            with self.subTest(state=key):
                self.assertEqual(
                    sight_check("I can see you, though I can't see your face.", SightGuard(key, True))[0], "replace"
                )

    def test_appearance_remarks_are_dropped_in_every_state(self) -> None:
        sentences = ("You look great today.", "You look nervous.", "You're looking sharp.", "Nice shirt!",
                     "Lovely background.", "Nice glasses.", "I love your background.", "I like your outfit.",
                     "Great headphones.", "You look tired.")
        for key in STATES:
            for camera_turn in (True, False):
                for sentence in sentences:
                    with self.subTest(state=key, camera_turn=camera_turn, sentence=sentence):
                        self.assertEqual(sight_check(sentence, SightGuard(key, camera_turn)), ("drop", "appearance"))

    def test_ordinary_seeing_and_looking_words_are_untouched(self) -> None:
        sentences = (
            "I see.", "I see what you mean.", "I see, that makes sense.", "I can see why that matters.",
            "I can see how that would help.", "I can see that you've done this before.",
            "I can see you're keen.", "I see you've worked in sales.", "As you can see, it's a long course.",
            "See you soon.", "See you in the next round.", "Let me see.", "Let's see how it goes.",
            "Let's look at your experience.", "Look, I understand.", "Looking forward to it.",
            "That looks like a good fit.", "It looks like you've thought about this.",
            "Watch out for the deadline.", "You'll want to watch the demo.", "Picture this.",
            "That paints a clear picture.", "Is that clear?", "That's clear, thank you.", "Clear enough.",
            "Your answer was clear.", "I'd love to see your approach in the mock call.",
            "We'll see how the mock call goes.", "Your point is clear.", "That's a fair point.",
        )
        for key in STATES:
            for camera_turn in (True, False):
                for sentence in sentences:
                    with self.subTest(state=key, camera_turn=camera_turn, sentence=sentence):
                        self.assertEqual(sight_check(sentence, SightGuard(key, camera_turn)), ("keep", ""))

    def test_each_truth_sentence_is_true_for_its_own_state(self) -> None:
        for key in STATES:
            with self.subTest(state=key):
                self.assertEqual(sight_check(TRUTH[key], SightGuard(key, True)), ("keep", ""))
                self.assertNotIn("audio", TRUTH[key].lower())
        self.assertEqual(TRUTH["unknown"], "I can't check the camera right now, but I can hear you fine.")

    def test_every_fixed_step_out_line_passes_its_own_check(self) -> None:
        for key, variants in STEP_OUT_FIXED.items():
            self.assertEqual(len(variants), 3, key)
            for line in variants:
                for sentence in re.split(r"(?<=[.?!])\s+", line):
                    with self.subTest(state=key, sentence=sentence):
                        self.assertEqual(sight_check(sentence, SightGuard(key, True)), ("keep", ""))
                        self.assertNotIn("audio", sentence.lower())

    def test_more_than_one_face_reads_as_present_in_the_facts(self) -> None:
        state = SightState("present", 2, "on", "ok")
        self.assertEqual(state.key, "present")
        self.assertIn("[camera check: face=present; faces=2; video=on]", facts_block(state))
        self.assertIn("faces=2", step_out_messages(state)[0]["content"])

    def test_the_facts_block_and_the_prompt_carry_no_time_or_appearance(self) -> None:
        for face, video in (("present", "on"), ("absent", "on"), ("unknown", "stalled"), ("unknown", "unknown")):
            state = SightState(face, 0, video, "ok")
            for text in (facts_block(state), step_out_messages(state)[0]["content"]):
                with self.subTest(face=face, video=video):
                    self.assertNotRegex(text, r"\d{1,2}:\d{2}|\d{4}-\d{2}-\d{2}|\bms\b|absent_ms")
                    self.assertIn("Never say", text)


class TestTheStreamGuard(unittest.TestCase):
    PHASES = ("opening", "icebreaker", "transition", "wrapup")

    def run_guard(self, text: str, sight: SightGuard | None, phase: str = "icebreaker") -> tuple[str, StreamGuard]:
        guard = StreamGuard(GuardContext(phase=phase, sight=sight))
        out = [*guard.feed(text), *guard.flush()]
        return " ".join(out).strip(), guard

    def test_the_first_wrong_claim_is_replaced_and_the_second_dropped(self) -> None:
        text, guard = self.run_guard(
            "Good question. I can see you clearly. Your camera is on. Tell me about your last role.",
            SightGuard("absent", True),
        )
        self.assertEqual(text.count(TRUTH["absent"]), 1)
        self.assertNotIn("clearly", text)
        self.assertNotIn("camera is on", text)
        self.assertIn("Tell me about your last role.", text)
        self.assertEqual(len(guard.sight_hits), 2)

    def test_audio_only_then_a_wrong_claim_gives_one_truth(self) -> None:
        text, _guard = self.run_guard(
            "I'm on audio only. I can't see you. Anyway, go on.", SightGuard("present", True)
        )
        self.assertNotIn("audio", text.lower())
        self.assertEqual(text.count(TRUTH["present"]), 1)
        self.assertNotIn("can't see", text)

    def test_an_appearance_remark_is_removed_and_the_rest_stays(self) -> None:
        text, guard = self.run_guard("You look great today. So, tell me about yourself.", SightGuard("present", False))
        self.assertNotIn("look great", text)
        self.assertIn("tell me about yourself", text)
        self.assertEqual([hit.rule for hit in guard.sight_hits], ["appearance"])

    def test_an_unprompted_claim_becomes_the_truth(self) -> None:
        for key in STATES:
            with self.subTest(state=key):
                text, guard = self.run_guard("Great, I can see you now. What do you do today?", SightGuard(key, False))
                self.assertIn(TRUTH[key], text)
                self.assertIn("What do you do today?", text)
                self.assertEqual([hit.rule for hit in guard.sight_hits], ["claim_unprompted"])

    def test_three_sight_rewrites_never_reach_the_hits_or_the_limit(self) -> None:
        text, guard = self.run_guard(
            "This is an audio-only call. I can see you clearly. You look great. Tell me more.",
            SightGuard("unknown", True),
        )
        self.assertEqual(len(guard.sight_hits), 3)
        result = guard.result
        self.assertEqual(result.hits, ())
        self.assertTrue(result.clean)
        self.assertFalse(result.fallback_used)
        self.assertIn("Tell me more.", text)

    def test_every_truth_sentence_passes_every_other_guard_rule(self) -> None:
        for phase in self.PHASES:
            for key in STATES:
                for camera_turn in (True, False):
                    with self.subTest(phase=phase, state=key, camera_turn=camera_turn):
                        text, guard = self.run_guard(TRUTH[key], SightGuard(key, camera_turn), phase)
                        self.assertEqual(text, TRUTH[key])
                        self.assertEqual(guard.result.hits, ())
                        self.assertFalse(guard.result.fallback_used)
                with self.subTest(phase=phase, state=key, sight="off"):
                    text, guard = self.run_guard(TRUTH[key], None, phase)
                    self.assertEqual(text, TRUTH[key])
                    self.assertEqual(guard.result.hits, ())

    def test_a_replacement_inside_a_reply_passes_the_other_rules(self) -> None:
        for phase in self.PHASES:
            for key in STATES:
                with self.subTest(phase=phase, state=key):
                    text, guard = self.run_guard(
                        "This is audio only. What did you enjoy most about it?", SightGuard(key, True), phase
                    )
                    self.assertIn(TRUTH[key], text)
                    self.assertEqual(guard.result.hits, ())

    def test_without_sight_the_guard_output_is_unchanged(self) -> None:
        for phase in self.PHASES:
            sample = "I can see why you'd ask. This is an audio-only call. You look great."
            with self.subTest(phase=phase):
                plain = StreamGuard(GuardContext(phase=phase))
                again = StreamGuard(GuardContext(phase=phase, sight=None))
                self.assertEqual([*plain.feed(sample), *plain.flush()], [*again.feed(sample), *again.flush()])
                self.assertEqual(again.sight_hits, [])


# ======================================================================================= the switch


class TestTheSwitch(unittest.TestCase):
    def test_only_on_is_on(self) -> None:
        self.assertFalse(sight_enabled({}))
        for value in ("", " ", "off", "OFF", "0", "1", "true", "yes", "enabled", "staff", "o n", "onn", "on;"):
            with self.subTest(value=value):
                self.assertFalse(sight_enabled({"R1_LEXY_SIGHT": value}))
        for value in ("on", "ON", " on ", "On\n", "\ton"):
            with self.subTest(value=value):
                self.assertTrue(sight_enabled({"R1_LEXY_SIGHT": value}))

    def test_the_environment_is_read_when_no_mapping_is_given(self) -> None:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            self.assertTrue(sight_enabled())
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("R1_LEXY_SIGHT", None)
            self.assertFalse(sight_enabled())


# ======================================================================================= sessions


class SightSession(MediaSim):
    """A Meet interview with ``R1_LEXY_SIGHT`` set as given (None = unset)."""

    async def boot_with(self, value: str | None, **kwargs: Any) -> SimpleNamespace:
        patcher = mock.patch.dict(os.environ, {})
        patcher.start()
        self.addCleanup(patcher.stop)
        if value is None:
            os.environ.pop("R1_LEXY_SIGHT", None)
        else:
            os.environ["R1_LEXY_SIGHT"] = value
        sim = await self.boot("on", mic="on", cam="on", **kwargs)
        sim.markers = []
        sim.handles = {}
        original = sim.interview._start_text

        def spy(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            handle = original(text, interruptible=interruptible, marker=marker, voice=voice)
            sim.markers.append((marker, sim.interview.machine.phase, interruptible, voice, text))
            sim.handles.setdefault(marker, []).append(handle)
            return handle

        sim.interview._start_text = spy  # type: ignore[method-assign]
        return sim

    def packet(self, sim: SimpleNamespace, data: Any, *, participant: Any = None, topic: str = SIGHT_TOPIC) -> None:
        sim.ctx.room.emit("data_received", SimpleNamespace(topic=topic, participant=participant, data=data))

    async def into_roleplay(self, sim: SimpleNamespace, learner_line: str | None = None) -> None:
        await self.in_icebreaker(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        await self.played_out(sim)
        if learner_line is not None:
            sim.interview._history.append(
                {"seq": 900, "role": "bot", "text": learner_line, "phase": "roleplay", "voice": LEARNER}
            )

    def markers_named(self, sim: SimpleNamespace, name: str) -> list[tuple]:
        return [item for item in sim.markers if item[0] == name]

    async def finished(self, sim: SimpleNamespace, name: str = "L-SIGHT-REPLAY") -> None:
        await self.until(lambda: bool(self.markers_named(sim, name)))
        await self.tick(sim, 1)


LINE = "Yes, I did fill in that form. So what is the course actually about?"


class TestPacketsInTheSession(SightSession):
    async def test_a_candidate_or_unknown_sender_can_never_forge_presence(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_with("on")
            for identity in (MEET_IDENTITY, "candidate", "someone-else", "", "agent-xyz"):
                self.packet(sim, raw(), participant=SimpleNamespace(identity=identity))
            self.packet(sim, raw(), participant=object())
        self.assertFalse(sim.interview._sight.active)
        self.assertIsNone(sim.interview._sight_state())
        rejected = [line for line in logs if line.get("error_type") == "r1_lexy_presence_rejected"]
        self.assertEqual({line.get("error_category") for line in rejected}, {"sender"})
        self.assertEqual(len(rejected), 6)

    async def test_a_forged_packet_after_real_ones_changes_nothing(self) -> None:
        sim = await self.boot_with("on")
        self.packet(sim, raw(seq=1, face="absent", faces=0))
        self.packet(sim, raw(seq=99, face="present"), participant=SimpleNamespace(identity=MEET_IDENTITY))
        self.assertEqual(sim.interview._sight_state().key, "absent")

    async def test_another_topic_never_reaches_sight(self) -> None:
        sim = await self.boot_with("on")
        for topic in ("r1presenc", "R1PRESENCE", "r1presence ", "r1ready", "", None):
            self.packet(sim, raw(), topic=topic)
        self.assertFalse(sim.interview._sight.active)

    async def test_no_bad_packet_raises_into_the_session(self) -> None:
        sim = await self.boot_with("on")
        weird = [None, b"", b"\xff\xfe", "text", 7, {"v": 1}, raw(extra_field="x" * 600), b"[" * 400,
                 raw(seq=-1), raw(face=None), memoryview(b"{}")]
        with capture_r1_logs() as logs:
            for data in weird:
                self.packet(sim, data)
            sim.ctx.room.emit("data_received", SimpleNamespace(topic=SIGHT_TOPIC, participant=None))  # no data
        self.assertFalse(sim.interview._sight.active)
        rejected = [line for line in logs if line.get("error_type") == "r1_lexy_presence_rejected"]
        self.assertEqual(len(rejected), len(weird) + 1)
        self.assertTrue(all(line.get("error_category") == "payload" for line in rejected))
        # the session goes on as normal
        await self.in_icebreaker(sim)
        self.assertFalse(sim.task.done())

    async def test_order_and_epoch_in_the_session_with_closed_log_labels(self) -> None:
        sim = await self.boot_with("on")
        with capture_r1_logs() as logs:
            self.packet(sim, raw(epoch=2, seq=5))
            self.packet(sim, raw(epoch=2, seq=5, face="absent", faces=0))
            self.packet(sim, raw(epoch=2, seq=4, face="absent", faces=0))
            self.packet(sim, raw(epoch=1, seq=50, face="absent", faces=0))
            self.packet(sim, raw(epoch=3, seq=1, face="absent", faces=0))
        self.assertEqual(sim.interview._sight_state().key, "absent")
        lines = sight_logs(logs)
        self.assertEqual(
            [(line["error_type"], line.get("error_category")) for line in lines],
            [("r1_lexy_presence", "first"), ("r1_lexy_presence_rejected", "order"),
             ("r1_lexy_presence_rejected", "order"), ("r1_lexy_presence_rejected", "order"),
             ("r1_lexy_presence", "change")],
        )
        # closed labels only: no payload field is ever logged
        allowed = {"timestamp", "level", "component", "event", "correlationId", "error_type",
                   "error_category", "schema", "method", "option_count", "duration_sec"}
        for line in lines:
            self.assertLessEqual(set(line), allowed, line)

    async def test_after_the_exit_packets_are_ignored(self) -> None:
        sim = await self.boot_with("on")
        sim.interview._exiting = True
        self.packet(sim, raw())
        self.assertFalse(sim.interview._sight.active)


class TestStaleInTheSession(SightSession):
    async def test_a_stale_stream_is_logged_once_and_reads_cant_check(self) -> None:
        sim = await self.boot_with("on")
        await self.in_icebreaker(sim)
        self.packet(sim, raw(face="present"))
        sim.clock.advance(SIGHT_STALE_SECONDS + 2)
        with capture_r1_logs() as logs:
            notes = []
            for text in ("Can you see me?", "Is my camera on?", "Am I visible?"):
                await self.speak(sim, text)
                notes.append(sim.interview._latest_reply.note or "")
        for note in notes:
            self.assertIn("[camera check: face=unknown; faces=0; video=unknown]", note)
        stale = [line for line in logs if line.get("error_type") == "r1_lexy_presence_gap"
                 and line.get("error_category") == "stale"]
        self.assertEqual(len(stale), 1)

    async def test_a_late_heartbeat_is_logged_as_a_gap_and_the_state_is_fresh_again(self) -> None:
        sim = await self.boot_with("on")
        self.packet(sim, raw(seq=1, face="absent", faces=0))
        sim.clock.advance(SIGHT_GAP_LOG_SECONDS + 1)
        with capture_r1_logs() as logs:
            self.packet(sim, raw(seq=2, face="absent", faces=0))
        late = [line for line in logs if line.get("error_type") == "r1_lexy_presence_gap"]
        self.assertEqual([line.get("error_category") for line in late], ["late"])
        self.assertAlmostEqual(late[0].get("duration_sec"), SIGHT_GAP_LOG_SECONDS + 1, places=2)
        self.assertEqual(sim.interview._sight_state().key, "absent")

    async def test_on_time_heartbeats_log_nothing(self) -> None:
        sim = await self.boot_with("on")
        self.packet(sim, raw(seq=1))
        with capture_r1_logs() as logs:
            for seq in range(2, 30):
                sim.clock.advance(5.0)
                self.packet(sim, raw(seq=seq))
                sim.interview._sight_state()
        self.assertEqual(sight_logs(logs), [])


class TestInterviewerPhases(SightSession):
    async def test_every_state_gives_its_own_facts_on_a_camera_turn(self) -> None:
        sim = await self.boot_with("on")
        await self.in_icebreaker(sim)
        states = [
            (dict(face="present", faces=1, video="on"), "face=present; faces=1; video=on", "present"),
            (dict(face="present", faces=2, video="on"), "face=present; faces=2; video=on", "present"),
            (dict(face="absent", faces=0, video="on"), "face=absent; faces=0; video=on", "absent"),
            (dict(face="unknown", faces=0, video="stalled", why="stalled"), "face=unknown; faces=0; video=stalled", "stalled"),
            (dict(face="unknown", faces=0, video="unknown", why="speaker_view"), "face=unknown; faces=0; video=unknown", "unknown"),
        ]
        for seq, (fields, facts, key) in enumerate(states, start=1):
            with self.subTest(facts=facts):
                self.packet(sim, raw(seq=seq, **fields))
                await self.speak(sim, "Sorry, can you see me?")
                reply = sim.interview._latest_reply
                self.assertIn(f"[camera check: {facts}]", reply.note or "")
                self.assertEqual((reply.note or "").count("[camera check:"), 1)
                ctx = sim.interview._interviewer_guard_context(reply)
                self.assertEqual((ctx.sight.state_key, ctx.sight.camera_turn), (key, True))

    async def test_a_non_camera_turn_is_byte_identical_with_or_without_sight(self) -> None:
        texts = ("I work in retail sales right now.", "As you can see from my experience, I like targets.",
                 "Do you see what I mean?", "Let me see, I think it was in 2021.")
        off = await self.boot_with(None)
        await self.in_icebreaker(off)
        plain = []
        for text in texts:
            await self.speak(off, text)
            plain.append(off.interview._latest_reply.note)
        on = await self.boot_with("on")
        await self.in_icebreaker(on)
        self.packet(on, raw(face="absent", faces=0))
        for text, expected in zip(texts, plain):
            with self.subTest(text=text):
                await self.speak(on, text)
                self.assertEqual(on.interview._latest_reply.note, expected)
                self.assertNotIn("camera check", on.interview._latest_reply.note or "")
                self.assertFalse(getattr(on.interview._latest_reply, "sight_turn", False))

    async def test_three_sight_rewrites_in_one_reply_post_nothing(self) -> None:
        sim = await self.boot_with("on")
        await self.in_icebreaker(sim)
        self.packet(sim, raw(face="absent", faces=0))
        await self.speak(sim, "Can you see me?")
        interview = sim.interview
        trips = list(interview._guard_trips)
        ledger_total = interview.engine.ledger.total
        flagged = interview.engine.ledger.flagged

        async def provider(_messages: Any):
            # token-like deltas (a leading space), as a model streams them
            for chunk in ("Yes, I can see you clearly.", " This is an audio-only call anyway.",
                          " You look great today.", " So, what do you do at the moment?"):
                yield chunk

        with capture_r1_logs() as logs:
            spoken = [chunk async for chunk in interview.llm_node_stream(SimpleNamespace(items=[]), provider)]
        text = "".join(str(chunk) for chunk in spoken)
        self.assertNotIn("audio", text.lower())
        self.assertNotIn("look great", text)
        self.assertNotIn("I can see you clearly", text)
        self.assertEqual(text.count(TRUTH["absent"]), 1)
        self.assertIn("what do you do at the moment?", text)
        # never a guard row, never in the ledger, never toward the three-hit limit
        self.assertEqual(interview._guard_trips, trips)
        self.assertEqual(interview.engine.ledger.total, ledger_total)
        self.assertEqual(interview.engine.ledger.flagged, flagged)
        self.assertFalse(interview.engine.ledger.flagged)
        sight_lines = [line for line in logs if line.get("error_type") == "r1_guard_sight"]
        self.assertEqual(sorted(line.get("error_category") for line in sight_lines),
                         ["appearance", "audio_only", "claim_contradicts"])

    async def test_the_detector_in_the_icebreaker_both_ways(self) -> None:
        sim = await self.boot_with("on")
        await self.in_icebreaker(sim)
        self.packet(sim, raw(face="present"))
        for text in ("Am I visible?", "Is my video on?", "Are you able to see me?", "Can you see my face?"):
            with self.subTest(text=text):
                await self.speak(sim, text)
                self.assertIn("[camera check:", sim.interview._latest_reply.note or "")
        for text in ("Do you see what I mean?", "Let me see.", "See you tomorrow.",
                     "As you can see from my experience, I like targets.", "Can you see my point?"):
            with self.subTest(text=text):
                await self.speak(sim, text)
                self.assertNotIn("camera check", sim.interview._latest_reply.note or "")

    async def test_a_camera_question_in_the_transition_gets_the_facts(self) -> None:
        sim = await self.boot_with("on")
        await self.in_icebreaker(sim)
        await self.advance_to_transition(SimpleNamespace(clock=sim.clock, interview=sim.interview, session=sim.session))
        self.packet(sim, raw(face="present"))
        await self.speak(sim, "Before we start, can you see me?")
        reply = sim.interview._latest_reply
        self.assertIn("[camera check: face=present; faces=1; video=on]", reply.note or "")
        self.assertIsNot(sim.interview.machine.phase, R1Phase.ROLEPLAY)


class TestTheStepOut(SightSession):
    async def step_out(self, sim: SimpleNamespace, question: str = "Sorry, can you see me?") -> int:
        before = len(sim.transcript)
        await self.speak(sim, question)
        return before

    async def test_happy_path_rows_history_and_logs(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        seen: list[list[dict[str, str]]] = []

        async def runner(messages: list[dict[str, str]]) -> str:
            seen.append(messages)
            return "Yes, I can see you on camera, so let's get back to the call."

        sim.interview._sight_runner = runner
        engine_turn = sim.interview.engine.turn
        with capture_r1_logs() as logs:
            before = await self.step_out(sim)
            await self.finished(sim)
        after = sim.transcript[before + 1:]
        self.assertEqual(after[0][1:], ("Lexy", "Yes, I can see you on camera, so let's get back to the call."))
        self.assertEqual(after[1][1:], ("Learner", LINE))
        self.assertEqual(len(after), 2)
        self.assertEqual(len(seen), 1)
        self.assertIn("face=present", seen[0][0]["content"])
        step = self.markers_named(sim, "L-SIGHT-STEP-OUT")
        replay = self.markers_named(sim, "L-SIGHT-REPLAY")
        self.assertEqual([(m[1], m[2], m[3]) for m in step], [(R1Phase.ASIDE, False, INTERVIEWER)])
        self.assertEqual([(m[1], m[2], m[3]) for m in replay], [(R1Phase.ROLEPLAY, False, LEARNER)])
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)
        # the engine never planned the camera turn (no learner reply, no judge)
        self.assertEqual(sim.interview.engine.turn, engine_turn)
        asked = [item for item in sim.interview._history if item.get("role") == "candidate"][-1]
        self.assertEqual(asked.get("phase"), "aside")
        types = error_types(logs)
        self.assertIn("r1_lexy_camera_turn", types)
        self.assertNotIn("r1_turn_plan", types)
        step_lines = [line for line in logs if line.get("error_type") == "r1_lexy_step_out"]
        self.assertEqual([line.get("error_category") for line in step_lines], ["generated"])
        self.assertEqual(step_lines[0].get("schema"), "present")

    async def test_the_candidate_and_step_out_rows_are_aside(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="absent", faces=0))

        async def runner(_messages: Any) -> str:
            return "I can't see your face right now, so let's carry on with the call."

        sim.interview._sight_runner = runner
        saved_before = len(self.writer.saved)
        await self.step_out(sim, "Can you see me?")
        await self.finished(sim)
        await self.until(lambda: any(row["text"] == LINE for row in self.writer.saved[saved_before:]))
        rows = self.writer.saved[saved_before:]
        candidate = [row for row in rows if row["speaker"] == "candidate" and row["text"] == "Can you see me?"]
        self.assertEqual([row["phase"] for row in candidate], ["aside"])
        step = [row for row in rows if row["speaker"] == "bot" and row["text"].startswith("I can't see your face")]
        self.assertEqual([row["phase"] for row in step], ["aside"])
        self.assertFalse(any(row["interrupted"] for row in rows if row["speaker"] == "bot"))

    async def test_a_timeout_speaks_a_fixed_line(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="unknown", faces=0, video="stalled", why="stalled"))
        cancelled = asyncio.Event()

        async def slow(_messages: Any) -> str:
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return "never"

        sim.interview._sight_runner = slow
        with mock.patch.object(r1_lexy_sight, "SIGHT_STEP_OUT_DEADLINE_SECONDS", 0.05), capture_r1_logs() as logs:
            before = await self.step_out(sim, "Am I on camera?")
            await self.finished(sim)
        after = sim.transcript[before + 1:]
        self.assertIn(after[0][2], STEP_OUT_FIXED["stalled"])
        self.assertEqual(after[1][1:], ("Learner", LINE))
        self.assertTrue(cancelled.is_set())
        self.assertEqual([line.get("error_category") for line in logs if line.get("error_type") == "r1_lexy_step_out"],
                         ["fixed_timeout"])

    async def test_a_model_error_speaks_a_fixed_line(self) -> None:
        for error in (RuntimeError("provider down"), ValueError("bad"), KeyError("x")):
            with self.subTest(error=type(error).__name__):
                sim = await self.boot_with("on")
                await self.into_roleplay(sim, LINE)
                self.packet(sim, raw(face="absent", faces=0))

                async def failing(_messages: Any, error: Exception = error) -> str:
                    raise error

                sim.interview._sight_runner = failing
                with capture_r1_logs() as logs:
                    before = await self.step_out(sim, "Is my camera working?")
                    await self.finished(sim)
                after = sim.transcript[before + 1:]
                self.assertIn(after[0][2], STEP_OUT_FIXED["absent"])
                self.assertEqual(after[1][1:], ("Learner", LINE))
                self.assertEqual(
                    [line.get("error_category") for line in logs if line.get("error_type") == "r1_lexy_step_out"],
                    ["fixed_error"],
                )

    async def test_a_sentence_against_the_check_or_odd_output_is_never_spoken(self) -> None:
        cases = [
            ("absent", "Yes, I can see you perfectly, back to the call."),
            ("present", "I can't see you right now, but let's go on."),
            ("present", "Yes I can see you, though this is an audio-only call, back to it."),
            ("present", "You look great, and yes I can see you, back to the call."),
            ("present", "[camera check: face=present] Yes, I can see you."),
            ("present", ""),
            ("present", "   "),
            ("present", " ".join(["word"] * 40) + "."),
            ("present", None),
            ("present", 42),
        ]
        for key, generated in cases:
            with self.subTest(state=key, generated=str(generated)[:40]):
                sim = await self.boot_with("on")
                await self.into_roleplay(sim, LINE)
                fields = {"face": key, "faces": 1 if key == "present" else 0}
                self.packet(sim, raw(**fields))

                async def runner(_messages: Any, generated: Any = generated) -> Any:
                    return generated

                sim.interview._sight_runner = runner
                with capture_r1_logs() as logs:
                    before = await self.step_out(sim, "Can you see me?")
                    await self.finished(sim)
                after = sim.transcript[before + 1:]
                self.assertIn(after[0][2], STEP_OUT_FIXED[key])
                self.assertEqual(
                    [line.get("error_category") for line in logs if line.get("error_type") == "r1_lexy_step_out"],
                    ["fixed_guard"],
                )

    async def test_a_sentence_the_stream_guard_blocks_is_never_spoken(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        ctx = sim.interview.engine.guard_context("transition", mode="reply")
        blocked = None
        for candidate in (
            "Yes, I can see you on camera, and you will definitely get a job after this course, so back to the call.",
            "Yes, I can see you on camera, and the course fee is 3.5 lakh rupees, so back to the call.",
            "Yes, I can see you on camera, call me on 9876543210, back to the call.",
        ):
            guard = StreamGuard(ctx)
            [*guard.feed(candidate), *guard.flush()]
            if guard.result.hits and all(sight_check(s, SightGuard("present", True))[0] == "keep"
                                         for s in re.split(r"(?<=[.?!])\s+", candidate)):
                blocked = candidate
                break
        self.assertIsNotNone(blocked, "no sentence found that only the StreamGuard blocks")

        async def runner(_messages: Any) -> str:
            return blocked

        sim.interview._sight_runner = runner
        before = await self.step_out(sim, "Can you see me?")
        await self.finished(sim)
        self.assertIn(sim.transcript[before + 1][2], STEP_OUT_FIXED["present"])

    async def test_the_fixed_lines_rotate_through_their_variants(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="absent", faces=0))

        async def failing(_messages: Any) -> str:
            raise RuntimeError("down")

        sim.interview._sight_runner = failing
        spoken = []
        for _ in range(4):
            before = await self.step_out(sim, "Can you see me?")
            await self.until(lambda before=before: len(sim.transcript) >= before + 3)
            await self.tick(sim, 1)
            spoken.append(sim.transcript[before + 1][2])
        self.assertEqual(spoken[:3], list(STEP_OUT_FIXED["absent"]))
        self.assertEqual(spoken[3], STEP_OUT_FIXED["absent"][0])

    async def test_the_candidate_talking_over_cuts_neither_line(self) -> None:
        sim = await self.boot_with("on", timed=True)
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))

        async def runner(_messages: Any) -> str:
            return "Yes, I can see you on camera, so back to the call."

        sim.interview._sight_runner = runner
        sim.session.manual = True  # the step-out line plays until released
        before = await self.step_out(sim, "Can you see me?")
        await self.until(lambda: bool(self.markers_named(sim, "L-SIGHT-STEP-OUT")))
        handle = sim.handles["L-SIGHT-STEP-OUT"][0]
        self.assertFalse(handle.allow_interruptions)
        # the candidate speaks over her; R1's own interrupt path must leave the line alone
        sim.session.emit("user_state_changed", SimpleNamespace(old_state="listening", new_state="speaking"))
        await sim.interview._interrupt_session()
        await self.settle()
        self.assertEqual(handle.interrupt_calls, 0)
        sim.session.emit("user_state_changed", SimpleNamespace(old_state="speaking", new_state="listening"))
        sim.session.release()
        await self.finished(sim)
        replay = sim.handles["L-SIGHT-REPLAY"][0]
        self.assertFalse(replay.allow_interruptions)
        self.assertEqual(handle.interrupt_calls + replay.interrupt_calls, 0)
        self.assertEqual(sim.transcript[before + 2][1:], ("Learner", LINE))

    async def test_the_learner_repeats_her_last_line_exactly_once(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))

        async def runner(_messages: Any) -> str:
            return "Yes, I can see you on camera, so back to the call."

        sim.interview._sight_runner = runner
        before = await self.step_out(sim, "Can you see me?")
        await self.finished(sim)
        await self.tick(sim, 5)
        after = [text for _at, who, text in sim.transcript[before + 1:] if who == "Learner"]
        self.assertEqual(after.count(LINE), 1)
        self.assertEqual(len(self.markers_named(sim, "L-SIGHT-REPLAY")), 1)
        self.assertEqual(sim.session.generated, [])  # no new learner line was generated

    async def test_a_camera_question_as_the_first_turn_of_the_mock_call(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim)  # no learner line placed by the test
        self.packet(sim, raw(face="present"))
        last = sim.interview._learner_last()

        async def runner(_messages: Any) -> str:
            return "Yes, I can see you on camera, so back to the call."

        sim.interview._sight_runner = runner
        before = await self.step_out(sim, "Can you see me?")
        await self.finished(sim, "L-SIGHT-STEP-OUT")
        await self.tick(sim, 2)
        after = sim.transcript[before + 1:]
        self.assertEqual(after[0][1:], ("Lexy", "Yes, I can see you on camera, so back to the call."))
        replays = self.markers_named(sim, "L-SIGHT-REPLAY")
        if last:
            self.assertEqual([m[4] for m in replays], [last])
        else:
            self.assertEqual(replays, [])
        self.assertIs(sim.interview.machine.phase, R1Phase.ROLEPLAY)
        self.assertFalse(sim.task.done())

    async def test_an_ordinary_mock_call_turn_goes_to_the_learner(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        called = []

        async def runner(_messages: Any) -> str:
            called.append(1)
            return "x"

        sim.interview._sight_runner = runner
        for text in self.IN_ROLE:
            with self.subTest(text=text):
                await self.speak(sim, text)
                self.assertEqual(sim.interview._latest_reply.candidate_text, text)
                self.assertIsNotNone(sim.interview._latest_reply.plan)
        self.assertEqual(called, [])
        self.assertEqual(self.markers_named(sim, "L-SIGHT-STEP-OUT"), [])

    IN_ROLE = TestTheCameraQuestion.IN_ROLE[:4]

    async def test_the_learner_guard_has_no_sight_rules(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        await self.speak(sim, "So what made you fill in the form?")
        reply = sim.interview._latest_reply
        self.assertIsNotNone(reply.plan)
        self.assertIsNone(reply.plan.guard_ctx.sight)

    async def test_the_interview_ending_during_a_step_out_leaves_nothing_behind(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        started = asyncio.Event()
        cancelled = asyncio.Event()

        async def hung(_messages: Any) -> str:
            started.set()
            try:
                await asyncio.sleep(2.0)
            except asyncio.CancelledError:
                cancelled.set()
                raise
            return "Yes, I can see you on camera, so back to the call."

        sim.interview._sight_runner = hung
        problems: list[dict] = []
        loop = asyncio.get_running_loop()
        previous = loop.get_exception_handler()
        loop.set_exception_handler(lambda _loop, context: problems.append(context))
        self.addCleanup(loop.set_exception_handler, previous)
        await self.step_out(sim, "Can you see me?")
        await asyncio.wait_for(started.wait(), 5)
        self.assertIs(sim.interview.machine.phase, R1Phase.ASIDE)
        sim.task.cancel()  # the job ends (a drain) while she is still generating the sentence
        with self.assertRaises(asyncio.CancelledError):
            await asyncio.wait_for(sim.task, 10)
        await self.settle()
        self.assertTrue(cancelled.is_set())
        self.assertEqual([task for task in sim.interview._background if not task.done()], [])
        self.assertEqual(self.markers_named(sim, "L-SIGHT-REPLAY"), [])
        self.assertEqual(problems, [])


class TestSpeculation(SightSession):
    async def prepare(self, value: str | None, *, packet: bool) -> SimpleNamespace:
        sim = await self.boot_with(value)
        await self.into_roleplay(sim, LINE)
        if packet:
            self.packet(sim, raw(face="present"))
        interview = sim.interview
        interview._spec_enabled = True
        interview._spec_runner = lambda _messages: None
        self.assertIsNotNone(interview.engine)
        interview._user_state = "listening"
        sim.session.current_speech = None
        return sim

    def run_spec(self, sim: SimpleNamespace, text: str, index: int) -> dict[str, int]:
        interview = sim.interview
        interview._spec = None
        interview._turn_finals = [text]
        interview._speculate_reply(SimpleNamespace(index=index))
        return dict(interview._spec_counts)

    async def test_only_a_camera_turn_is_skipped_once_active(self) -> None:
        sim = await self.prepare("on", packet=True)
        counts = self.run_spec(sim, "Can you see me?", 50)
        self.assertEqual(counts.get("skipped_camera"), 1)
        for index, text in enumerate(("What does the course cost?", "Do you see my point?", "Let me see."), start=51):
            counts = self.run_spec(sim, text, index)
        self.assertEqual(counts.get("skipped_camera"), 1)

    async def test_off_or_inactive_speculation_is_unchanged(self) -> None:
        for value, packet in ((None, False), ("off", True), ("garbage", True), ("on", False)):
            with self.subTest(value=value, packet=packet):
                sim = await self.prepare(value, packet=packet)
                counts = self.run_spec(sim, "Can you see me?", 60)
                self.assertNotIn("skipped_camera", counts)


class TestOffAndInactive(SightSession):
    async def drive(self, sim: SimpleNamespace) -> dict[str, Any]:
        await self.in_icebreaker(sim)
        self.packet(sim, raw(face="absent", faces=0))
        await self.speak(sim, "Can you see me?")
        reply = sim.interview._latest_reply
        ctx = sim.interview._interviewer_guard_context(reply)
        return {"note": reply.note, "sight": ctx.sight, "sight_turn": getattr(reply, "sight_turn", None)}

    async def test_off_unset_or_garbage_is_todays_path(self) -> None:
        for value in (None, "", "off", "OFF", "1", "true", "yes", "staff", "o n"):
            with self.subTest(value=value):
                with capture_r1_logs() as logs:
                    sim = await self.boot_with(value)
                    self.assertIsNone(sim.interview._sight)
                    seen = await self.drive(sim)
                self.assertNotIn("camera check", seen["note"] or "")
                self.assertIsNone(seen["sight"])
                self.assertIsNone(seen["sight_turn"])
                self.assertEqual(sight_logs(logs), [])
                self.assertNotIn("r1_guard_sight", error_types(logs))

    async def test_on_without_a_packet_is_todays_path(self) -> None:
        with capture_r1_logs() as logs:
            sim = await self.boot_with("on")
            await self.in_icebreaker(sim)
            await self.speak(sim, "Can you see me?")
        reply = sim.interview._latest_reply
        self.assertNotIn("camera check", reply.note or "")
        self.assertIsNone(sim.interview._interviewer_guard_context(reply).sight)
        self.assertEqual(sight_logs(logs), [])

    async def test_on_without_a_packet_the_mock_call_question_goes_to_the_learner(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        await self.speak(sim, "Can you see me?")
        self.assertEqual(self.markers_named(sim, "L-SIGHT-STEP-OUT"), [])
        self.assertIsNotNone(sim.interview._latest_reply.plan)
        self.assertEqual(sim.interview._latest_reply.candidate_text, "Can you see me?")

    async def test_off_the_mock_call_question_goes_to_the_learner(self) -> None:
        sim = await self.boot_with(None)
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        await self.speak(sim, "Can you see me?")
        self.assertEqual(self.markers_named(sim, "L-SIGHT-STEP-OUT"), [])
        self.assertIsNotNone(sim.interview._latest_reply.plan)

    async def test_a_browser_round_never_turns_it_on(self) -> None:
        sim = await self.boot_with("on", meet=False)
        self.assertIsNone(sim.interview._sight)


# ======================================================================================= phone + packaging


def _imports(path: Path, *, top_level_only: bool) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    nodes = tree.body if top_level_only else list(ast.walk(tree))
    if top_level_only:
        # top-level statements, including those inside top-level try/if blocks
        expanded: list[ast.AST] = []
        stack = list(tree.body)
        while stack:
            node = stack.pop()
            expanded.append(node)
            if isinstance(node, (ast.Try, ast.If)):
                stack.extend(node.body)
                stack.extend(getattr(node, "orelse", []))
                stack.extend(getattr(node, "finalbody", []))
                for handler in getattr(node, "handlers", []):
                    stack.extend(handler.body)
        nodes = expanded
    names: set[str] = set()
    for node in nodes:
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module and node.level == 0:
            names.add(node.module.split(".")[0])
    return names


def _closure(start: list[str], *, top_level_only: bool) -> set[str]:
    first_party = {path.stem for path in HERE.glob("*.py")}
    seen: set[str] = set()
    todo = [name for name in start if name in first_party]
    while todo:
        name = todo.pop()
        if name in seen:
            continue
        seen.add(name)
        for imported in _imports(HERE / f"{name}.py", top_level_only=top_level_only):
            if imported in first_party and imported not in seen:
                todo.append(imported)
    return seen


class TestPhoneIsolation(unittest.TestCase):
    PHONE = sorted(path.stem for path in HERE.glob("phone*.py"))

    def test_the_phone_modules_never_reach_the_sight_module(self) -> None:
        self.assertTrue(self.PHONE)
        reached = _closure(self.PHONE, top_level_only=False)  # lazy imports included
        self.assertNotIn("r1_lexy_sight", reached)
        self.assertNotIn("r1_session", reached)

    def test_what_the_worker_loads_at_import_never_reaches_the_sight_module(self) -> None:
        reached = _closure(["agent", *self.PHONE], top_level_only=True)
        self.assertNotIn("r1_lexy_sight", reached)
        self.assertNotIn("r1_guard", reached)

    def test_only_r1_session_and_r1_guard_import_the_sight_module(self) -> None:
        importers = sorted(
            path.stem for path in HERE.glob("*.py")
            if path.stem != "r1_lexy_sight" and "r1_lexy_sight" in _imports(path, top_level_only=False)
        )
        self.assertIn("r1_session", importers)
        self.assertTrue(all(name.startswith("r1_") for name in importers), importers)
        # r1_guard's import is lazy (inside the sight rule), so the guard alone never loads it
        self.assertNotIn("r1_lexy_sight", _imports(HERE / "r1_guard.py", top_level_only=True))

    def test_the_sight_module_imports_no_phone_or_agent_code(self) -> None:
        reached = _imports(HERE / "r1_lexy_sight.py", top_level_only=False)
        self.assertFalse({name for name in reached if name.startswith("phone") or name == "agent"})

    def test_the_phone_modules_and_r1_routing_never_name_the_sight_switch_or_topic(self) -> None:
        for name in [*self.PHONE, "agent", "r1_routing"]:
            source = (HERE / f"{name}.py").read_text(encoding="utf-8")
            with self.subTest(module=name):
                self.assertNotIn("R1_LEXY_SIGHT", source)
                self.assertNotIn("r1presence", source)
                self.assertNotIn("r1_lexy_sight", source)


class TestPackaging(unittest.TestCase):
    def test_the_module_ships_and_compiles_in_ci(self) -> None:
        dockerfile = (HERE / "Dockerfile").read_text(encoding="utf-8").replace("\r\n", "\n")
        copy_lines = re.findall(r"^COPY agent\.py .*\./$", dockerfile, flags=re.M)
        self.assertEqual(len(copy_lines), 1)
        self.assertIn("r1_lexy_sight.py", copy_lines[0].split())
        quality = (ROOT / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        compile_lines = [line for line in quality.splitlines() if "py_compile" in line]
        self.assertTrue(any("app/voice-livekit/r1_lexy_sight.py" in line for line in compile_lines))

    def test_this_module_runs_in_every_r1_sdk_list(self) -> None:
        quality = (ROOT / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        lists = [line for line in quality.splitlines() if "tests.test_r1_lexy_sight " in line + " "]
        self.assertGreaterEqual(len(lists), 2)
        for line in lists:
            self.assertIn("tests.test_r1_lexy_sight_independent", line)


# ====================================================== left out of 2ebc8253 (the defects, now fixed)


class TestDefectPacketForwardCompat(unittest.TestCase):
    def test_a_valid_packet_with_unknown_extra_fields_is_accepted(self) -> None:
        # A later API or watcher adds a field (slice 2's scene note, a reason code): the voice
        # must still read the presence it knows, or the feature goes dark with no error.
        for extra in ({"scene": "desk"}, {"reason": "ok", "lux": 3}, {"v2_hint": None}):
            with self.subTest(extra=extra):
                self.assertIsNotNone(parse_presence(json.dumps(body(**extra)).encode()))

    def test_the_version_must_be_the_integer_one(self) -> None:
        for value in (True, 1.0):
            with self.subTest(v=value):
                self.assertIsNone(parse_presence(raw(v=value)))


class TestDefectGuardMissesNaturalClaims(unittest.TestCase):
    def test_a_claim_to_see_them_while_the_face_is_absent_is_replaced(self) -> None:
        for sentence in ("Yes, I'm able to see you.", "I am able to see you.", "I can clearly see you.",
                         "Yes, you're on my screen.", "Your video is coming through fine."):
            with self.subTest(sentence=sentence):
                self.assertEqual(sight_check(sentence, SightGuard("absent", True))[0], "replace")

    def test_a_claim_not_to_see_them_while_present_is_replaced(self) -> None:
        for sentence in ("I'm not able to see you.", "I'm unable to see you.", "I'm not seeing you.",
                         "Sorry, I'm not able to see your face.", "I can't really see you.",
                         "Nope, can't see you.", "Your camera isn't on.", "Your face isn't visible.",
                         "I don't have your video.", "Your camera seems to be off."):
            with self.subTest(sentence=sentence):
                self.assertEqual(sight_check(sentence, SightGuard("present", True))[0], "replace")


class TestDefectDetector(unittest.TestCase):
    def test_in_role_sentences_are_not_camera_questions(self) -> None:
        for text in ("Can you see me in that role?", "Can you see me at the office tomorrow?",
                     "Can you see me on Monday for the demo?", "Do you see my video on the course page?"):
            with self.subTest(text=text):
                self.assertFalse(is_camera_question(text))

    def test_common_indian_english_camera_questions_are_caught(self) -> None:
        for text in ("Is my video coming?", "Are you getting my video?", "You are able to see me, right?",
                     "My video is visible?"):
            with self.subTest(text=text):
                self.assertTrue(is_camera_question(text))


class TestDefectStepOutSession(SightSession):
    async def test_a_second_camera_question_while_she_generates_never_reaches_the_learner(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))
        gate = asyncio.Event()
        calls: list[int] = []

        async def runner(_messages: Any) -> str:
            calls.append(1)
            await gate.wait()
            return "Yes, I can see you on camera, so back to the call."

        sim.interview._sight_runner = runner
        engine_turn = sim.interview.engine.turn
        with capture_r1_logs() as logs:
            await self.speak(sim, "Can you see me?")
            await self.until(lambda: bool(calls))
            self.assertIs(sim.interview.machine.phase, R1Phase.ASIDE)
            await self.speak(sim, "Hello? Can you see me?")  # nothing is playing yet: they ask again
            gate.set()
            await self.finished(sim)
        # The repeat is said to Lexy too: the learner engine must not plan it as a role-play turn
        # (that is a learner LLM reply in role, a judged turn and a role-play transcript row).
        self.assertEqual(sim.interview.engine.turn, engine_turn)
        self.assertNotIn("r1_turn_plan", [line.get("error_type") for line in logs])
        latest = sim.interview._latest_reply
        self.assertFalse(latest is not None and latest.plan is not None
                         and latest.candidate_text == "Hello? Can you see me?")

    async def test_a_camera_question_in_a_coach_aside_is_answered_by_lexy_from_the_check(self) -> None:
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="absent", faces=0))
        sim.interview._enter(R1Phase.ASIDE)  # an aside is an interviewer phase (brief, voice section)
        await self.speak(sim, "Can you see me?")
        reply = sim.interview._latest_reply
        self.assertIsNone(reply.plan)  # not a learner reply
        self.assertIn("[camera check: face=absent", reply.note or "")

    async def test_every_row_the_step_out_writes_stays_out_of_scoring(self) -> None:
        # The scorer and the gate read role-play rows (app/api/src/lib/r1/transcript.ts
        # computeTranscriptStats: phase === 'roleplay'); aside rows are left out.
        sim = await self.boot_with("on")
        await self.into_roleplay(sim, LINE)
        self.packet(sim, raw(face="present"))

        async def runner(_messages: Any) -> str:
            return "Yes, I can see you on camera, so back to the call."

        sim.interview._sight_runner = runner
        saved = len(self.writer.saved)
        await self.speak(sim, "Can you see me?")
        await self.finished(sim)
        await self.until(lambda: any(row["text"] == LINE for row in self.writer.saved[saved:]))
        rows = self.writer.saved[saved:]
        self.assertEqual([row["phase"] for row in rows if row["phase"] == "roleplay"], [],
                         [(row["speaker"], row["phase"], row["text"]) for row in rows])


if __name__ == "__main__":
    unittest.main()
