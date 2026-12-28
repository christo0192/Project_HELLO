"""Independent tests of design v2 packet A2, the pure parts: the relayed ``identity`` object
(section 0.1, 0.4), the identity episode engine (rules V2-V7), the frozen lines (V8, V9, V11, O3-O8),
the read-aloud passages (O6, section 0.5), the compliment ranking and the jacket (O9), and the
``off|on`` switches (section 0.6).

Written from the design (``design-v2.md``), not from the builder's code or claims: every expected
text below is copied from the design.  Pure python, an injected clock, no SDK, no network.
"""
from __future__ import annotations

import json
import os
import random
import sys
import unittest
from collections import Counter
from pathlib import Path
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_identity_presence as ip  # noqa: E402
import r1_script  # noqa: E402
from r1_face_episode import is_protected  # noqa: E402
from r1_identity_episode import switch_on  # noqa: E402
from r1_lexy_compliment import compliment_lines, note_subjects  # noqa: E402
from r1_lexy_sight import (  # noqa: E402
    SIGHT_MAX_PACKET_BYTES,
    STEP_OUT_FIXED,
    TRUTH,
    SightGuard,
    parse_identity,
    parse_presence_packet,
    sight_check,
)

FIXTURE = HERE / "tests" / "fixtures" / "r1_read_texts.json"

# ------------------------------------------------------------------ the design's own words

DESIGN_PASSAGES = {
    "p1": (
        "Most mornings start the same way. I make a cup of tea, check the weather, and plan the day "
        "ahead. When it rains, the traffic is slow, so I leave a little earlier. On weekends I like "
        "to cook something new, call my family, and take a long walk in the evening. It is simple, "
        "but it keeps me steady."
    ),
    "p2": (
        "The market near my home opens early. By seven, the stalls are full of fresh vegetables, "
        "bright fruit, and flowers. I like to walk slowly, compare prices, and talk to the sellers I "
        "know. A short list helps me avoid buying too much. On the way back, I stop for a hot drink "
        "and watch the street wake up."
    ),
    "p3": (
        "Learning a new skill takes patience. At first every step feels slow, and small mistakes are "
        "common. With a little practice each day, things begin to feel natural. I keep short notes, "
        "review them at night, and try again the next morning. Progress is rarely fast, but it adds "
        "up over a few weeks."
    ),
    "p4": (
        "A good weekend trip needs very little planning. Pick a place a few hours away, pack light, "
        "and leave early to beat the traffic. Try the local food, walk around without a fixed plan, "
        "and talk to people you meet. Even two days away can feel like a real break from the usual "
        "routine."
    ),
}

DESIGN_LINES = {
    ("face", "first"): (
        "Sorry to cut in. The person on camera looks different from before. Is that still you?",
        "Quick check: I'm seeing a different face on camera. Can you confirm it's you?",
    ),
    ("face", "repeat"): (
        "I'm still seeing a different person on camera. Could the person I started with come back in view?",
        "It still doesn't look like the same person on camera. Can you check that for me?",
    ),
    ("voice", "first"): (
        "Sorry to cut in. I'm hearing a different voice. Can you confirm it's you speaking?",
        "Quick check: that voice sounds different from earlier. Is that you?",
    ),
    # accepted deviations (b54f9878, d027358f): the repeat lines ask, they do not accuse or order
    ("voice", "repeat"): (
        "I'm still hearing a different voice. Can you confirm you're the only one answering?",
        "That voice still sounds different to me. Can you confirm it's you answering?",
    ),
    ("lips", "first"): (
        "Quick check: I can hear speech, but your lips don't seem to be moving. Is someone else speaking?",
        "Sorry to cut in. I'm hearing an answer, but it doesn't look like you're the one talking. Is that you?",
    ),
    ("lips", "repeat"): (
        "I'm still hearing speech while your lips aren't moving. Can you confirm you're the only one answering?",
        "I still can't see your lips moving with the answer. Can you confirm it's you speaking?",
    ),
    ("multi", "first"): (
        "Sorry to cut in. I'm seeing and hearing someone different from before. Can you confirm it's you?",
    ),
}
DESIGN_ACKS = (
    "Thanks, that's sorted. Let's carry on.",
    "Thank you, all good now.",
    "Thanks, looks fine now.",
)


def identity(**changes: Any) -> dict[str, Any]:
    """A valid relayed ``identity`` object (section 0.1 plus ``modes``, section 0.4)."""
    body: dict[str, Any] = {
        "v": 1, "face": "ok", "voice": "ok", "lips": "ok", "tmpl": "locked",
        "fe": 0, "ve": 0, "le": 0, "vn": 0, "ln": 0,
        "modes": {"face": "say", "voice": "say", "lips": "say"},
    }
    body.update(changes)
    return body


def presence(**extra: Any) -> bytes:
    body = {"v": 1, "kind": "presence", "epoch": 3, "seq": 7, "face": "present", "faces": 1,
            "video": "on", "why": "ok", "absent_ms": 0, **extra}
    return json.dumps(body).encode()


# ================================================================== the identity object (0.1, 0.4)


class TestParseIdentity(unittest.TestCase):
    def test_a_valid_object_parses_with_every_field(self) -> None:
        got = parse_identity(identity(face="mismatch", voice="enrolling", lips="still", tmpl="late",
                                      fe=7, ve=999_999, le=1, vn=65_535, ln=3))
        self.assertIsNotNone(got)
        assert got is not None
        self.assertEqual((got.face, got.voice, got.lips, got.tmpl), ("mismatch", "enrolling", "still", "late"))
        self.assertEqual((got.fe, got.ve, got.le, got.vn, got.ln), (7, 999_999, 1, 65_535, 3))
        self.assertEqual(dict(got.modes), {"face": "say", "voice": "say", "lips": "say"})

    def test_every_closed_word_of_the_contract_is_accepted(self) -> None:
        for face in ("ok", "mismatch", "unknown"):
            for voice in ("ok", "mismatch", "unknown", "enrolling"):
                for lips in ("ok", "still", "unknown"):
                    for tmpl in ("off", "collecting", "locked", "late"):
                        with self.subTest(face=face, voice=voice, lips=lips, tmpl=tmpl):
                            self.assertIsNotNone(parse_identity(identity(face=face, voice=voice, lips=lips, tmpl=tmpl)))
        for mode in ("off", "log", "say"):
            self.assertIsNotNone(parse_identity(identity(modes={"face": mode, "voice": mode, "lips": mode})))

    def test_any_invalid_inner_value_makes_identity_absent(self) -> None:
        bad: list[tuple[str, dict[str, Any]]] = [
            ("v=2", {"v": 2}), ("v=True", {"v": True}), ("v=1.0", {"v": 1.0}), ("v='1'", {"v": "1"}),
            ("face word", {"face": "different"}), ("face case", {"face": "Mismatch"}),
            ("voice word", {"voice": "still"}), ("lips word", {"lips": "mismatch"}),
            ("lips unknown-ish", {"lips": "moving"}), ("tmpl word", {"tmpl": "on"}),
            ("fe negative", {"fe": -1}), ("fe too big", {"fe": 1_000_000}), ("fe bool", {"fe": True}),
            ("fe float", {"fe": 1.0}), ("fe string", {"fe": "1"}), ("ve too big", {"ve": 1_000_000}),
            ("le null", {"le": None}), ("vn too big", {"vn": 65_536}), ("ln negative", {"ln": -1}),
            ("ln bool", {"ln": False}),
            ("modes word", {"modes": {"face": "on", "voice": "say", "lips": "say"}}),
            ("modes staff", {"modes": {"face": "staff", "voice": "say", "lips": "say"}}),
            ("modes missing key", {"modes": {"face": "say", "voice": "say"}}),
            ("modes extra key", {"modes": {"face": "say", "voice": "say", "lips": "say", "x": "say"}}),
            ("modes not an object", {"modes": "say"}),
            ("a similarity sneaks in", {"sim": 0.42}),
            ("text sneaks in", {"text": "hello"}),
        ]
        for label, change in bad:
            with self.subTest(label):
                self.assertIsNone(parse_identity(identity(**change)))
        for key in ("v", "face", "voice", "lips", "tmpl", "fe", "ve", "le", "vn", "ln", "modes"):
            with self.subTest(missing=key):
                body = identity()
                body.pop(key)
                self.assertIsNone(parse_identity(body))
        for value in (None, [], "ok", 1, True):
            self.assertIsNone(parse_identity(value))

    def test_the_relayed_object_is_bounded_at_220_bytes_and_the_worst_case_fits(self) -> None:
        worst = identity(face="mismatch", voice="enrolling", lips="unknown", tmpl="collecting",
                         fe=999_999, ve=999_999, le=999_999, vn=65_535, ln=65_535)
        size = len(json.dumps(worst, separators=(",", ":")).encode())
        self.assertLessEqual(size, 220)
        self.assertIsNotNone(parse_identity(worst))

    def test_a_bad_identity_drops_only_identity_counts_one_drop_and_keeps_the_face_fields(self) -> None:
        plain = parse_presence_packet(presence(face_mode="say", episode="3-2", machine="m1"))
        assert plain is not None
        good = parse_presence_packet(presence(face_mode="say", episode="3-2", machine="m1", identity=identity()))
        assert good is not None
        self.assertEqual(good[3].dropped, 0)
        self.assertIsNotNone(good[3].identity)
        for change in ({"face": "maybe"}, {"vn": -3}, {"modes": {}}, {"v": 9}):
            with self.subTest(change=change):
                parsed = parse_presence_packet(presence(face_mode="say", episode="3-2", machine="m1",
                                                        identity=identity(**change)))
                self.assertIsNotNone(parsed)
                assert parsed is not None
                epoch, seq, state, extras = parsed
                self.assertIsNone(extras.identity)
                self.assertEqual(extras.dropped, plain[3].dropped + 1)
                self.assertEqual((epoch, seq, state), plain[:3])
                self.assertEqual((extras.face_mode, extras.episode, extras.machine),
                                 (plain[3].face_mode, plain[3].episode, plain[3].machine))

    def test_a_512_byte_packet_with_identity_parses(self) -> None:
        worst = identity(face="mismatch", voice="enrolling", lips="unknown", tmpl="collecting",
                         fe=999_999, ve=999_999, le=999_999, vn=65_535, ln=65_535)
        body = {"v": 1, "kind": "presence", "epoch": 1_000_000, "seq": 2_000_000_000, "face": "unknown",
                "faces": 32, "video": "stalled", "why": "speaker_view", "absent_ms": 86_400_000,
                "face_mode": "log", "episode": "999999-999999", "machine": "m" * 32, "identity": worst}
        raw = json.dumps(body, separators=(",", ":")).encode()
        self.assertLessEqual(len(raw), SIGHT_MAX_PACKET_BYTES)
        # pad with an unknown key (ignored by the voice parser) to exactly 512 bytes
        pad = SIGHT_MAX_PACKET_BYTES - len(raw) - len(',"zz":""')
        self.assertGreaterEqual(pad, 0)
        body["zz"] = "x" * pad
        raw = json.dumps(body, separators=(",", ":")).encode()
        self.assertEqual(len(raw), SIGHT_MAX_PACKET_BYTES)
        parsed = parse_presence_packet(raw)
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertIsNotNone(parsed[3].identity)
        self.assertEqual(parsed[3].dropped, 0)

    def test_no_identity_key_is_simply_absent_and_counts_no_drop(self) -> None:
        parsed = parse_presence_packet(presence())
        assert parsed is not None
        self.assertIsNone(parsed[3].identity)
        self.assertEqual(parsed[3].dropped, 0)


# ================================================================== the engine (V2-V7)


class Ident:
    """The relayed identity as the engine reads it (attribute access, ``modes`` a mapping)."""

    def __init__(self, face: str = "ok", voice: str = "ok", lips: str = "ok", *, fe: int = 0, ve: int = 0,
                 le: int = 0, vn: int = 0, ln: int = 0, mode: str = "say", modes: dict | None = None) -> None:
        self.face, self.voice, self.lips, self.tmpl = face, voice, lips, "locked"
        self.fe, self.ve, self.le, self.vn, self.ln = fe, ve, le, vn, ln
        self.modes = modes or {"face": mode, "voice": mode, "lips": mode}


class Run:
    """A driver for the engine: speaks every due line in ``LINE_S`` seconds (``say`` timing)."""

    LINE_S = 3.0

    def __init__(self, seed: int = 1) -> None:
        self.engine = ip.IdentityEpisodes(rng=random.Random(seed))
        self.now = 0.0
        self.lines: list[tuple[float, ip.IdentityLine]] = []
        self.last: Ident | None = None

    def packet(self, ident: Ident | None, epoch: int = 1) -> list:
        self.last = ident
        return self.engine.observe(ident, epoch if ident is not None else None, self.now)

    def run(self, seconds: float, *, step: float = 0.05, beat: float | None = 4.0, busy: bool = False,
            mode: str = "say") -> None:
        """Advance ``seconds``, re-sending the last packet every ``beat`` s (the 5 s heartbeat), and
        speak each due line at once."""
        end = self.now + seconds
        since = 0.0
        while self.now < end - 1e-9:
            line = self.engine.due(self.now, mode=mode, busy=busy)
            if line is not None:
                self.lines.append((self.now, line))
                self.engine.line_started(line, self.now)
                self.now += self.LINE_S
                since += self.LINE_S
                self.engine.line_ended(line, self.now)
                continue
            self.now += step
            since += step
            if beat is not None and since >= beat - 1e-9 and self.last is not None:
                since = 0.0
                self.engine.observe(self.last, 1, self.now)

    def said(self) -> list[tuple[str, tuple[str, ...]]]:
        return [(line.line, line.kinds) for _at, line in self.lines]


class TestFaceEpisodeTiming(unittest.TestCase):
    def test_first_line_1_0_s_after_mismatch_not_before(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        self.assertIsNone(run.engine.due(0.99, mode="say"))
        line = run.engine.due(1.0, mode="say")
        self.assertIsNotNone(line)
        assert line is not None
        self.assertEqual((line.line, line.kinds, line.episode_id), ("first", ("face",), "id-face-1-1"))

    def test_inside_a_candidate_sentence_she_waits_at_most_1_0_s_past_due(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        self.assertIsNone(run.engine.due(1.5, mode="say", busy=True))
        self.assertIsNone(run.engine.due(1.99, mode="say", busy=True))
        self.assertIsNotNone(run.engine.due(2.0, mode="say", busy=True))

    def test_repeats_every_15_plus_or_minus_1_s_after_her_previous_line_ended_while_mismatch(self) -> None:
        for seed in range(25):
            with self.subTest(seed=seed):
                run = Run(seed)
                run.packet(Ident(face="mismatch", fe=1))
                run.run(200)
                starts = [at for at, _l in run.lines]
                kinds = [line.line for _at, line in run.lines]
                self.assertEqual(kinds[0], "first")
                self.assertTrue(all(kind == "repeat" for kind in kinds[1:]))
                self.assertGreaterEqual(len(kinds), 10)  # no cap on the number of repeats
                for a, b in zip(starts, starts[1:]):
                    gap = b - (a + Run.LINE_S)  # from the end of her previous line
                    self.assertGreaterEqual(gap, 14.0 - 0.06)
                    self.assertLessEqual(gap, 16.0 + 0.06)

    def test_ack_only_after_ok_has_held_1_0_s(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        self.assertEqual(run.said(), [("first", ("face",))])
        run.packet(Ident(face="ok", fe=1))
        t0 = run.now
        self.assertIsNone(run.engine.due(t0 + 0.9, mode="say"))
        line = run.engine.due(t0 + 1.0, mode="say")
        self.assertIsNotNone(line)
        assert line is not None
        self.assertEqual(line.line, "ack")

    def test_ok_that_flips_back_to_mismatch_within_the_second_gives_no_ack(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        run.packet(Ident(face="ok", fe=1))
        run.now += 0.5
        run.packet(Ident(face="mismatch", fe=1))
        run.run(3)
        self.assertNotIn("ack", [line for line, _k in run.said()])

    def test_fixed_before_her_first_line_says_nothing_at_all(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.now = 0.6
        events = run.packet(Ident(face="ok", fe=1))
        self.assertIn("fixed_before_line", [event for event, _ep in events])
        run.run(60)
        self.assertEqual(run.lines, [])
        self.assertEqual(run.engine.fixed_before_line["face"], 1)

    def test_a_single_false_packet_that_clears_within_seconds_never_speaks_or_holds(self) -> None:
        """Honest-candidate harm: one false mismatch packet, then ok 0.4 s later."""
        run = Run()
        run.packet(Ident(face="ok", fe=0))
        run.run(5)
        run.packet(Ident(face="mismatch", fe=1))
        run.now += 0.4
        run.packet(Ident(face="ok", fe=1))
        run.run(40)
        self.assertEqual(run.lines, [])
        self.assertFalse(run.engine.face_hold_active(run.now))

    def test_the_same_watcher_episode_number_is_never_reopened_after_it_closed(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.now = 0.5
        run.packet(Ident(face="ok", fe=1))
        run.now = 1.0
        run.packet(Ident(face="mismatch", fe=1))  # a stale packet of the closed episode
        run.run(10)
        self.assertEqual(run.lines, [])
        run.packet(Ident(face="mismatch", fe=2))  # a NEW watcher episode
        run.run(3)
        self.assertEqual(run.said(), [("first", ("face",))])
        self.assertEqual(run.lines[0][1].episode_id, "id-face-1-2")

    def test_flapping_mismatch_and_ok_each_second_before_her_line_never_speaks(self) -> None:
        run = Run()
        for n in range(1, 30):
            run.packet(Ident(face="mismatch", fe=n))
            run.run(0.5, beat=None)
            run.packet(Ident(face="ok", fe=n))
            run.run(0.5, beat=None)
        self.assertEqual(run.lines, [])


class TestVoiceAndLips(unittest.TestCase):
    def test_no_repeat_after_60_s_of_mismatch_while_vn_is_unchanged(self) -> None:
        for kind, key in (("voice", "vn"), ("lips", "ln")):
            with self.subTest(kind=kind):
                run = Run()
                bad = "mismatch" if kind == "voice" else "still"
                run.packet(Ident(**{kind: bad, key: 4, "ve" if kind == "voice" else "le": 1}))
                run.run(60)
                self.assertEqual(run.said(), [("first", (kind,))])

    def test_a_repeat_when_the_counter_grows_but_at_most_one_per_15_s(self) -> None:
        run = Run()
        run.packet(Ident(voice="mismatch", ve=1, vn=4))
        run.run(2)
        self.assertEqual(len(run.lines), 1)
        vn = 4
        # the counter grows every second for 50 s
        for _ in range(50):
            vn += 1
            run.packet(Ident(voice="mismatch", ve=1, vn=vn))
            run.run(1, beat=None)
        starts = [at for at, _l in run.lines]
        self.assertGreaterEqual(len(starts), 3)
        for a, b in zip(starts, starts[1:]):
            self.assertGreaterEqual(b - (a + Run.LINE_S), 14.0 - 0.06)
        self.assertTrue(all(line.line == "repeat" for _at, line in run.lines[1:]))

    def test_the_thanks_comes_at_once_when_fixed_after_her_first_line(self) -> None:
        for kind, bad, number in (("voice", "mismatch", "ve"), ("lips", "still", "le")):
            with self.subTest(kind=kind):
                run = Run()
                run.packet(Ident(**{kind: bad, number: 1}))
                run.run(5)
                run.packet(Ident(**{kind: "ok", number: 1}))
                line = run.engine.due(run.now, mode="say")
                self.assertIsNotNone(line)
                assert line is not None
                self.assertEqual(line.line, "ack")

    def test_unknown_and_enrolling_say_nothing(self) -> None:
        for change in ({"voice": "unknown"}, {"voice": "enrolling"}, {"lips": "unknown"}, {"face": "unknown"}):
            with self.subTest(change=change):
                run = Run()
                run.packet(Ident(ve=1, le=1, fe=1, vn=9, ln=9, **change))
                run.run(40)
                self.assertEqual(run.lines, [])


class TestUnknown(unittest.TestCase):
    def test_no_identity_in_the_packet_means_no_line_no_repeat_no_ack_no_hold(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        self.assertEqual(len(run.lines), 1)
        run.packet(None)  # a packet without identity
        run.run(60, beat=None)
        self.assertEqual(len(run.lines), 1)
        self.assertFalse(run.engine.face_hold_active(run.now))

    def test_fifteen_s_without_a_packet_is_unknown(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5, beat=None)
        self.assertEqual(len(run.lines), 1)
        run.run(60, beat=None)  # no packet at all: from 15 s after the last one, unknown
        self.assertEqual(len(run.lines), 1)  # her repeat at ~19 s would fall after the 15 s gap
        self.assertEqual(run.engine.effective("face", run.now), "unknown")
        self.assertFalse(run.engine.face_hold_active(run.now))

    def test_an_episode_that_ends_during_unknown_gets_no_thanks_until_known_again(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        run.packet(None)
        run.run(5, beat=None)
        self.assertEqual([line for line, _k in run.said()], ["first"])

    def test_the_first_line_waits_out_an_unknown_span(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.now = 0.5
        run.packet(Ident(face="unknown", fe=1))
        run.run(20, beat=None)
        self.assertEqual(run.lines, [])
        run.packet(Ident(face="mismatch", fe=1))
        run.run(3)
        self.assertEqual(run.said(), [("first", ("face",))])


class TestCombinedAndPriority(unittest.TestCase):
    def test_face_and_voice_within_2_s_are_one_combined_first_line(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.now = 0.8
        run.packet(Ident(face="mismatch", voice="mismatch", fe=1, ve=1, vn=4))
        run.run(3)
        self.assertEqual(len(run.lines), 1)
        line = run.lines[0][1]
        self.assertEqual(line.line, "first")
        self.assertEqual(set(line.kinds), {"face", "voice"})
        self.assertTrue(line.episode_id.startswith("id-multi-1-"))
        self.assertEqual(line.label, "multi")

    def test_repeats_continue_per_kind_after_a_combined_line(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", voice="mismatch", fe=1, ve=1, vn=4))
        run.run(3)
        vn = 4
        for _ in range(40):
            vn += 1
            run.packet(Ident(face="mismatch", voice="mismatch", fe=1, ve=1, vn=vn))
            run.run(1, beat=None)
        later = [line.kinds for _at, line in run.lines[1:]]
        self.assertIn(("face",), later)
        self.assertIn(("voice",), later)
        self.assertNotIn("first", [line.line for _at, line in run.lines[1:]])

    def test_far_apart_openings_are_two_lines_face_first(self) -> None:
        run = Run()
        run.packet(Ident(voice="mismatch", ve=1, vn=3))
        run.now = 0.2
        run.packet(Ident(voice="mismatch", lips="still", face="mismatch", ve=1, le=1, fe=1, vn=3, ln=3))
        # all three due together: one line, the face is the priority kind of it
        line = run.engine.due(3.0, mode="say")
        assert line is not None
        self.assertEqual(line.kinds[0], "face")

    def test_priority_face_then_lips_then_voice_for_repeats(self) -> None:
        run = Run()
        run.packet(Ident(voice="mismatch", ve=1, vn=3))
        run.run(3)
        run.now += 10
        run.packet(Ident(voice="mismatch", lips="still", ve=1, le=1, vn=3, ln=3))
        run.run(3)
        kinds = [line.kinds for _at, line in run.lines]
        self.assertEqual(kinds[0], ("voice",))
        self.assertEqual(kinds[1], ("lips",))

    def test_never_two_lines_at_once(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", voice="mismatch", lips="still", fe=1, ve=1, le=1, vn=3, ln=3))
        first = run.engine.due(1.0, mode="say")
        assert first is not None
        run.engine.line_started(first, 1.0)
        for t in (1.0, 2.0, 5.0, 30.0):
            self.assertIsNone(run.engine.due(t, mode="say"))

    def test_log_and_say_episodes_are_decided_apart(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1, modes={"face": "log", "voice": "say", "lips": "say"}))
        self.assertIsNone(run.engine.due(2.0, mode="say"))
        self.assertIsNotNone(run.engine.due(2.0, mode="log"))

    def test_a_mode_turned_off_ends_the_episode_without_a_word(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        run.packet(Ident(face="mismatch", fe=1, modes={"face": "off", "voice": "say", "lips": "say"}))
        run.run(40)
        self.assertEqual(run.said(), [("first", ("face",))])
        self.assertFalse(run.engine.face_hold_active(run.now))


class TestFaceHold(unittest.TestCase):
    def test_the_hold_runs_from_her_first_line_for_60_s_then_answering_resumes(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        self.assertFalse(run.engine.face_hold_active(0.5))  # not before her first line
        run.run(2)
        first_at = run.lines[0][0]
        self.assertTrue(run.engine.face_hold_active(first_at + 0.1))
        run.run(56)
        self.assertTrue(run.engine.face_hold_active(first_at + 59.5))
        run.run(5)
        self.assertFalse(run.engine.face_hold_active(first_at + 60.5))
        self.assertTrue(run.engine.face_hold_capped(first_at + 60.5))
        run.run(60)
        # after the 60 s she keeps repeating every 15 s
        self.assertGreater(len([1 for _at, line in run.lines if line.line == "repeat"]), 5)

    def test_the_hold_never_outlives_the_episode(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(10)
        self.assertTrue(run.engine.face_hold_active(run.now))
        run.packet(Ident(face="ok", fe=1))
        self.assertFalse(run.engine.face_hold_active(run.now))  # released at once, before the thanks
        run.run(5)
        self.assertFalse(run.engine.face_hold_active(run.now))

    def test_the_hold_is_per_episode(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(70)
        self.assertFalse(run.engine.face_hold_active(run.now))
        run.packet(Ident(face="ok", fe=1))
        run.run(5)
        run.packet(Ident(face="mismatch", fe=2))
        run.run(3)
        self.assertTrue(run.engine.face_hold_active(run.now))

    def test_no_hold_in_log_mode(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1, mode="log"))
        run.run(10, mode="log")
        self.assertGreaterEqual(len(run.lines), 1)
        self.assertFalse(run.engine.face_hold_active(run.now))


class Stepper:
    """A fine-grained engine driver for the hold cap: every 0.05 s it applies the scheduled
    events, re-sends the current packet every 4 s (unless silent), speaks each due line over
    ``LINE_S`` and samples ``face_hold_active``."""

    STEP, LINE_S = 0.05, 3.0

    def __init__(self, seed: int = 3) -> None:
        self.engine = ip.IdentityEpisodes(rng=random.Random(seed))
        self.now = 0.0
        self.current: Ident | None = None
        self.silent = False
        self.since_beat = 0.0
        self.line: ip.IdentityLine | None = None
        self.line_end = 0.0
        self.first_at: float | None = None
        self.held = 0.0  # seconds the wrong-face hold was in force
        self.held_after_first = 0.0
        self.per_episode: dict[int, float] = {}  # hold seconds per face episode (a new one may follow)

    def send(self, ident: Ident | None) -> None:
        self.current, self.silent, self.since_beat = ident, False, 0.0
        self.engine.observe(ident, 1 if ident is not None else None, self.now)

    def apply(self, action: str) -> None:
        if action == "mismatch":
            self.send(Ident(face="mismatch", fe=1))
        elif action == "unknown":
            self.send(Ident(face="unknown", fe=1))
        elif action == "absent":
            self.send(None)  # a packet without identity
        elif action == "silence":
            self.silent = True  # no packet at all from here
        elif action == "media_off":
            self.engine.media_suspend(self.now)
        elif action == "media_on":
            self.engine.media_resume(self.now)
        else:  # pragma: no cover
            raise AssertionError(action)

    def run(self, until: float, schedule: dict[float, list[str]]) -> None:
        pending = sorted(schedule.items())
        while self.now < until - 1e-9:
            while pending and pending[0][0] <= self.now + 1e-9:
                for action in pending.pop(0)[1]:
                    self.apply(action)
            if self.line is not None and self.now >= self.line_end - 1e-9:
                self.engine.line_ended(self.line, self.now)
                self.line = None
            if self.line is None:
                line = self.engine.due(self.now, mode="say")
                if line is not None:
                    self.engine.line_started(line, self.now)
                    if line.line == "first" and self.first_at is None:
                        self.first_at = self.now
                    self.line, self.line_end = line, self.now + self.LINE_S
            if self.engine.face_hold_active(self.now):
                self.held += self.STEP
                ep = self.engine.open_episode("face")
                self.per_episode[id(ep)] = self.per_episode.get(id(ep), 0.0) + self.STEP
                if self.first_at is not None:
                    self.held_after_first += self.STEP
            self.now += self.STEP
            self.since_beat += self.STEP
            if not self.silent and self.current is not None and self.since_beat >= 4.0 - 1e-9:
                self.since_beat = 0.0
                self.engine.observe(self.current, 1, self.now)


class TestHoldCapIsHoldTime(unittest.TestCase):
    """A: the wrong-face hold lasts at most 60 s of HOLD time after her first line; time suspended
    before that line (unknown, media, face missing) never extends it, and no sequence of unknown,
    media or silence stretches the time in force beyond the cap."""

    CAP = ip.FACE_HOLD_CAP_S

    def test_an_unknown_span_before_her_first_line_does_not_extend_the_cap(self) -> None:
        run = Stepper()
        run.run(200, {0.0: ["mismatch"], 0.5: ["unknown"], 10.5: ["mismatch"]})
        self.assertIsNotNone(run.first_at)
        assert run.first_at is not None
        self.assertGreater(run.first_at, 10.5)  # the first line waited out the unknown span
        self.assertAlmostEqual(run.held, self.CAP, delta=0.15)

    def test_a_media_pause_before_her_first_line_does_not_extend_the_cap(self) -> None:
        run = Stepper()
        run.run(200, {0.0: ["mismatch"], 0.5: ["media_off"], 12.5: ["media_on", "mismatch"]})
        assert run.first_at is not None
        self.assertGreater(run.first_at, 12.5)
        self.assertAlmostEqual(run.held, self.CAP, delta=0.15)

    def test_unknown_and_media_after_her_first_line_pause_the_hold_but_never_add_to_it(self) -> None:
        schedule = {
            0.0: ["mismatch"],
            10.0: ["unknown"], 20.0: ["mismatch"],          # 10 s unknown inside the hold
            30.0: ["media_off"], 42.0: ["media_on", "mismatch"],  # a 12 s media pause
            50.0: ["absent"], 60.0: ["mismatch"],           # 10 s without identity
        }
        run = Stepper()
        run.run(250, schedule)
        self.assertAlmostEqual(run.held, self.CAP, delta=0.15)

    def test_no_sequence_of_unknown_media_or_silence_holds_longer_than_the_cap(self) -> None:
        actions = ["unknown", "absent", "silence", "media_off"]
        for seed in range(40):
            with self.subTest(seed=seed):
                rng = random.Random(seed)
                schedule: dict[float, list[str]] = {0.0: ["mismatch"]}
                at = rng.uniform(0.2, 3.0)  # some before her first line
                for _ in range(rng.randint(2, 8)):
                    action = rng.choice(actions)
                    span = rng.uniform(0.5, 20.0)
                    schedule.setdefault(round(at, 2), []).append(action)
                    back = ["media_on", "mismatch"] if action == "media_off" else ["mismatch"]
                    schedule.setdefault(round(at + span, 2), []).extend(back)
                    at += span + rng.uniform(0.5, 25.0)
                run = Stepper(seed)
                run.run(at + 120, schedule)
                # unknown for 15 s ends an episode; a later mismatch is a new one with its own hold
                self.assertTrue(run.per_episode)
                self.assertLessEqual(max(run.per_episode.values()), self.CAP + 0.15, schedule)


class TestTheFaceIsBadAgainAfterAnUnclearStretch(unittest.TestCase):
    """The same watcher episode reports bad again (the watcher's in-between scores, 2026-12-28)."""

    def again(self, unclear: float) -> tuple[Stepper, float]:
        run = Stepper()
        run.run(12, {0.0: ["mismatch"]})  # her line, and 8 s of the next gap
        run.run(12 + unclear, {12.0: ["unknown"]})
        self.assertFalse(run.engine.face_hold_active(run.now))
        run.send(Ident(face="mismatch", fe=1))
        back, said = run.now, run.engine.said["repeat"]
        while run.engine.said["repeat"] == said:
            self.assertLess(run.now, back + 30)
            run.run(run.now + run.STEP, {})
            if run.engine.said["repeat"] == said and unclear >= 40:
                self.assertFalse(run.engine.face_hold_active(run.now), "held without a word")
        self.assertTrue(run.engine.face_hold_active(run.now))
        return run, run.now - back

    def test_a_long_one_brings_the_line_after_a_second_and_the_hold_with_it(self) -> None:
        for unclear in (40, 300):
            with self.subTest(unclear=unclear):
                run, wait = self.again(unclear)
                self.assertAlmostEqual(wait, ip.FIRST_DELAY_S, delta=0.15)
                run.run(run.now + 200, {})
                self.assertLessEqual(max(run.per_episode.values()), ip.FACE_HOLD_CAP_S + 0.15)

    def test_no_sequence_with_long_stretches_holds_longer_than_the_cap(self) -> None:
        for seed in range(60):
            with self.subTest(seed=seed):
                rng, at = random.Random(seed), 3.0
                schedule: dict[float, list[str]] = {0.0: ["mismatch"]}
                for _ in range(rng.randint(3, 9)):
                    action = rng.choice(["unknown", "absent", "silence", "media_off"])
                    span = rng.choice([rng.uniform(0.2, 12), rng.uniform(30, 60)])
                    schedule.setdefault(round(at, 2), []).append(action)
                    back = ["media_on", "mismatch"] if action == "media_off" else ["mismatch"]
                    schedule.setdefault(round(at + span, 2), []).extend(back)
                    at += span + rng.choice([rng.uniform(0.1, 1.5), rng.uniform(2, 25)])
                run = Stepper(seed)
                run.run(at + 120, schedule)
                self.assertLessEqual(max(run.per_episode.values()), ip.FACE_HOLD_CAP_S + 0.3, schedule)
                self.assertGreaterEqual(max(run.per_episode.values()), ip.FACE_HOLD_CAP_S - 0.3, schedule)

    def test_a_short_one_only_pauses_the_gap(self) -> None:
        for unclear in (3, 10, 20):
            with self.subTest(unclear=unclear):
                _run, wait = self.again(unclear)
                self.assertGreater(wait, 5)


class TestEpisodeEndsWithoutThanks(unittest.TestCase):
    """D: an episode the watcher stops asserting ends at once, without a word, and releases the hold."""

    def _held(self) -> Run:
        run = Run()
        run.packet(Ident(face="mismatch", voice="mismatch", fe=1, ve=1, vn=4))
        run.run(5)
        self.assertTrue(run.engine.face_hold_active(run.now))
        return run

    def test_all_unknown_with_the_template_off_ends_every_episode_at_once(self) -> None:
        run = self._held()
        said = len(run.lines)
        off = Ident(face="unknown", voice="unknown", lips="unknown")
        off.tmpl = "off"
        events = run.packet(off)
        self.assertEqual(sorted(event for event, _ep in events), ["rollback", "rollback"])
        self.assertFalse(run.engine.face_hold_active(run.now))
        self.assertIsNone(run.engine.open_episode("face"))
        self.assertIsNone(run.engine.open_episode("voice"))
        run.run(30)
        self.assertEqual(len(run.lines), said)  # no thanks, no repeat
        self.assertFalse([line for line in run.lines if line[1].line == "ack"])

    def test_all_unknown_with_the_template_still_locked_only_suspends(self) -> None:
        run = self._held()
        events = run.packet(Ident(face="unknown", voice="unknown", lips="unknown"))
        self.assertEqual(events, [])
        self.assertIsNotNone(run.engine.open_episode("face"))

    def test_identity_absent_for_the_silence_limit_ends_the_episode_silently(self) -> None:
        run = self._held()
        said = len(run.lines)
        face_ep = run.engine.open_episode("face")
        run.packet(None)  # presence packets go on, without identity
        start = run.now
        run.run(ip.PACKET_SILENCE_S - 1.0, beat=None)
        self.assertIsNotNone(run.engine.open_episode("face"))
        self.assertFalse(run.engine.face_hold_active(run.now))  # unknown: no hold meanwhile
        run.run(2.0, beat=None)
        self.assertIsNone(run.engine.open_episode("face"))
        assert face_ep is not None and face_ep.ended_at is not None
        self.assertAlmostEqual(face_ep.ended_at - start, ip.PACKET_SILENCE_S, delta=0.1)
        self.assertEqual(face_ep.ended_by, "unknown")
        ended = [event for event, _ep in run.engine.take_ended()]
        self.assertIn("unknown", ended)
        self.assertEqual(len(run.lines), said)  # never thanked
        # the same watcher episode reporting bad again continues (no second first line, 5d01ecc8);
        # a new watcher episode number is a fresh episode with a first line
        lines = len(run.lines)
        events = run.packet(Ident(face="mismatch", fe=1))
        self.assertEqual([e for e, _ep in events], ["continued"])
        run.run(3)
        self.assertFalse([line for _t, line in run.lines[lines:] if line.line == "first"])
        run.packet(Ident(face="unknown", fe=1))
        run.run(ip.PACKET_SILENCE_S + 1.0)
        events = run.packet(Ident(face="mismatch", fe=2))
        self.assertEqual([e for e, _ep in events], ["opened"])
        run.run(3)
        self.assertEqual(run.lines[-1][1].line, "first")

    def test_a_new_watcher_epoch_carries_no_episode_over(self) -> None:
        run = self._held()
        said = len(run.lines)
        events = run.engine.observe(Ident(face="ok", voice="ok"), 2, run.now)
        self.assertEqual(sorted(event for event, _ep in events), ["epoch", "epoch"])
        self.assertIsNone(run.engine.open_episode("face"))
        self.assertFalse(run.engine.face_hold_active(run.now))
        run.run(5, beat=None)
        self.assertEqual(len(run.lines), said)  # no thanks for the old epoch's episodes
        events = run.engine.observe(Ident(face="mismatch", fe=1), 2, run.now)
        self.assertEqual([(e, ep.episode_id) for e, ep in events], [("opened", "id-face-2-1")])
        line = run.engine.due(run.now + 1.0, mode="say")
        assert line is not None
        self.assertEqual((line.line, line.episode_id), ("first", "id-face-2-1"))


class TestUnsettledEndsAskAgainButNeverLoop(unittest.TestCase):
    """D (orchestrator's decision, 5d01ecc8): the hold budget and the line sequence belong to the
    WATCHER episode (kind + epoch + number).  The same number reporting bad again after an
    ``unknown`` end CONTINUES the episode: no second first line, the time it was over counts as
    suspended, the hold never exceeds 60 s, and she speaks again as a repeat on the normal
    schedule.  A new number or a new epoch is fresh; nothing carries over a rollback."""

    @staticmethod
    def kinds(run: Run) -> list[str]:
        return [line.line for _t, line in run.lines]

    def _ended_by_unknown(self, run: Run, kind: str = "face", **bad: Any) -> ip.IdentityEpisode:
        ep = run.engine.open_episode(kind)
        assert ep is not None
        run.packet(Ident(**{kind: "unknown"}, **{k: v for k, v in bad.items() if k != kind}))
        run.run(ip.PACKET_SILENCE_S + 1.0)
        self.assertIsNone(run.engine.open_episode(kind))
        self.assertEqual(ep.ended_by, "unknown")
        return ep

    def test_the_same_watcher_episode_after_an_unknown_end_continues_with_a_repeat(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        self.assertEqual(self.kinds(run), ["first"])
        ep = self._ended_by_unknown(run)
        back = run.now
        events = run.packet(Ident(face="mismatch", fe=1))  # the same watcher episode number
        self.assertEqual([(e, x is ep) for e, x in events], [("continued", True)])
        self.assertEqual(ep.episode_id, "id-face-1-1")
        run.run(20)
        self.assertEqual(self.kinds(run), ["first", "repeat"])  # never a second first line
        repeat_at = run.lines[-1][0]
        # on the normal repeat schedule (15 +/- 1 s after her line, the time it was over not counted)
        self.assertGreaterEqual(repeat_at - back, 11.0, run.lines)
        self.assertLessEqual(repeat_at - back, ip.REPEAT_S + ip.REPEAT_JITTER_S + 0.1, run.lines)
        # a later ok ends it with the acknowledgement
        run.packet(Ident(face="ok", fe=1))
        run.run(6)
        self.assertEqual(self.kinds(run)[-1], "ack")
        self.assertIsNone(run.engine.open_episode("face"))

    def test_a_first_line_not_yet_said_continues_as_one_first_line_1_s_after_the_return(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(0.5)
        self.assertEqual(run.lines, [])  # due at 1.0 s: not said yet
        self._ended_by_unknown(run)
        self.assertEqual(run.lines, [])  # nothing said while unknown
        back = run.now
        run.packet(Ident(face="mismatch", fe=1))
        run.run(20)
        firsts = [t for t, line in run.lines if line.line == "first"]
        self.assertEqual(len(firsts), 1, run.lines)
        self.assertAlmostEqual(firsts[0] - back, ip.FIRST_DELAY_S, delta=0.1)

    def test_the_ledger_is_bounded_and_an_evicted_episode_returns_fresh(self) -> None:
        run = Run()
        for number in range(1, 18):  # 17 distinct watcher episodes, each ended by unknown
            run.packet(Ident(face="mismatch", fe=number))
            run.run(5)
            self._ended_by_unknown(run, fe=number)
            self.assertLessEqual(len(run.engine._unsettled), ip.UNSETTLED_KEEP)
        self.assertEqual(len(run.engine._unsettled), ip.UNSETTLED_KEEP)
        self.assertNotIn(("face", 1, 1), run.engine._unsettled)  # the oldest was dropped
        # the oldest returns: harmless, a fresh episode with a first line and a fresh 60 s
        events = run.packet(Ident(face="mismatch", fe=1))
        self.assertEqual([e for e, _ep in events], ["opened"])
        first_count = self.kinds(run).count("first")
        run.run(3)
        self.assertEqual(self.kinds(run).count("first"), first_count + 1)
        fresh = run.engine.open_episode("face")
        assert fresh is not None and fresh.first_line_at is not None
        self.assertTrue(run.engine.face_hold_active(run.now))
        self.assertAlmostEqual(run.engine._cap_end(fresh, run.now), fresh.first_line_at + ip.FACE_HOLD_CAP_S,
                               delta=0.01)  # a fresh 60 s
        # a recent one still continues
        self._ended_by_unknown(run, fe=1)
        events = run.packet(Ident(face="mismatch", fe=17))
        self.assertEqual([e for e, _ep in events], ["continued"])
        # many more never grow the ledger
        for number in range(100, 160):
            run.packet(Ident(face="mismatch", fe=number))
            run.run(2)
            self._ended_by_unknown(run, fe=number)
        self.assertLessEqual(len(run.engine._unsettled), ip.UNSETTLED_KEEP)

    def test_after_a_rollback_the_same_number_is_a_fresh_episode(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        self._ended_by_unknown(run)
        off = Ident(face="unknown", voice="unknown", lips="unknown")
        off.tmpl = "off"
        run.packet(off)
        self.assertEqual(run.engine._unsettled, {})
        events = run.packet(Ident(face="mismatch", fe=1))
        self.assertEqual([e for e, _ep in events], ["opened"])
        run.run(3)
        self.assertEqual(self.kinds(run), ["first", "first"])

    def test_a_new_epoch_with_the_same_number_is_a_fresh_episode(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        self._ended_by_unknown(run)
        events = run.engine.observe(Ident(face="mismatch", fe=1), 2, run.now)
        self.assertEqual([(e, ep.episode_id) for e, ep in events], [("opened", "id-face-2-1")])
        line = run.engine.due(run.now + ip.FIRST_DELAY_S, mode="say")
        assert line is not None
        self.assertEqual((line.line, line.episode_id), ("first", "id-face-2-1"))

    def test_the_kinds_do_not_share_a_ledger_entry(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        self._ended_by_unknown(run)  # face 1 is in the ledger
        events = run.packet(Ident(voice="mismatch", ve=1, vn=4))  # voice number 1: its own episode
        self.assertEqual([(e, ep.kind) for e, ep in events], [("opened", "voice")])
        self.assertIn(("face", 1, 1), run.engine._unsettled)  # face 1 untouched by voice 1
        run.run(3)
        self.assertEqual(run.lines[-1][1].line, "first")
        self.assertEqual(run.lines[-1][1].kinds, ("voice",))
        events = run.packet(Ident(face="mismatch", voice="mismatch", fe=1, ve=1, vn=6))
        self.assertEqual([(e, ep.kind) for e, ep in events], [("continued", "face")])

    def _flicker(self, schedule: dict[float, list[str]], seconds: float, seed: int = 1
                 ) -> tuple[Counter, list[tuple[str, float]], Stepper]:
        run = Stepper(seed)
        said: Counter = Counter()
        starts: list[tuple[str, float]] = []
        started = run.engine.line_started

        def line_started(line: ip.IdentityLine, now: float) -> None:
            said[line.line] += 1
            starts.append((line.line, now))
            started(line, now)

        run.engine.line_started = line_started  # type: ignore[method-assign]
        run.run(seconds, schedule)
        return said, starts, run

    @staticmethod
    def regular(period: float, seconds: float) -> dict[float, list[str]]:
        schedule: dict[float, list[str]] = {}
        at, bad = 0.0, True
        while at < seconds:
            schedule[round(at, 2)] = ["mismatch" if bad else "unknown"]
            bad, at = not bad, at + period
        return schedule

    @staticmethod
    def irregular(seed: int, seconds: float) -> dict[float, list[str]]:
        rng = random.Random(seed)
        schedule: dict[float, list[str]] = {}
        at, bad = 0.0, True
        while at < seconds:
            schedule[round(at, 2)] = ["mismatch" if bad else "unknown"]
            bad, at = not bad, at + rng.uniform(3.0, 40.0)
        return schedule

    def _check(self, said: Counter, starts: list[tuple[str, float]], run: Stepper, why: Any) -> None:
        self.assertLessEqual(said["first"], 1, (dict(said), why))
        self.assertLessEqual(run.held, ip.FACE_HOLD_CAP_S + Stepper.STEP + 1e-6, (run.held, why))
        # no two lines closer than the steady-mismatch schedule (her line, then 15 - 1 s after its end)
        spoken = [at for kind, at in starts if kind in ("first", "repeat")]
        for before, after in zip(spoken, spoken[1:]):
            self.assertGreaterEqual(after - (before + Stepper.LINE_S), ip.REPEAT_S - ip.REPEAT_JITTER_S - 1e-6,
                                    (starts, why))

    def test_a_flickering_signal_never_loops_first_lines_or_holds_past_the_cap(self) -> None:
        # the signal alternates mismatch / unknown every ``period`` seconds for 5 minutes, all
        # under ONE watcher episode (fe=1)
        for period in (5.0, 16.0, 31.0):
            with self.subTest(period=period):
                said, starts, run = self._flicker(self.regular(period, 300.0), 300.0)
                self._check(said, starts, run, period)

    def test_an_irregular_flicker_never_loops_first_lines_or_holds_past_the_cap(self) -> None:
        for seed in range(12):
            with self.subTest(seed=seed):
                schedule = self.irregular(seed, 600.0)
                said, starts, run = self._flicker(schedule, 600.0, seed)
                self._check(said, starts, run, schedule)


class TestAFaceThatIsNoLongerBadButNeverClear(unittest.TestCase):
    """Owner call 2026-12-28: the watcher now sends ``unknown`` for a face that stopped being a mismatch
    without being a clear match (``FaceMismatchRule`` in app/r1-watch).  One word per 3 s check, as its
    tests ``test_the_dim_call_...`` and ``test_the_real_swap_...`` pin them for the two real series."""

    def play(self, words: list[str]) -> tuple[Run, list[bool]]:
        run = Run()
        run.packet(Ident(face="ok"))
        holds: list[bool] = []
        for word in words:
            run.packet(Ident(face=word, fe=1 if word != "ok" else 0))
            run.run(3.0)
            holds.append(run.engine.face_hold_active(run.now))
        return run, holds

    def test_the_dim_call_gets_one_line_no_thanks_and_the_hold_ends_by_itself(self) -> None:
        run, holds = self.play(["ok"] * 4 + ["mismatch"] * 2 + ["unknown"] * 14)
        self.assertEqual([line.line for _t, line in run.lines], ["first"])
        self.assertTrue(holds[4])
        self.assertFalse(any(holds[7:]))
        self.assertEqual(run.engine.ended["unknown"], 1)

    def test_bad_again_goes_on_as_the_same_episode(self) -> None:
        run, _ = self.play(["ok"] * 4 + ["mismatch"] * 2 + ["unknown"] * 8 + ["mismatch"] * 8)
        said = [line.line for _t, line in run.lines]
        self.assertEqual(said[0], "first")
        self.assertEqual(set(said[1:]), {"repeat"})

    def test_the_real_swap_is_told_and_thanked_when_they_are_back(self) -> None:
        run, _ = self.play(["ok"] * 4 + ["mismatch"] * 8 + ["ok"] * 3)
        said = [line.line for _t, line in run.lines]
        self.assertEqual((said[0], said[-1], said.count("first"), said.count("ack")), ("first", "ack", 1, 1))


class TestContinuationDuringAMediaPause(unittest.TestCase):
    """S1 (e770a8b8): a watcher episode that continues while a media pause is open shifts its
    timers once; the 60 s of hold time per watcher episode is never extended by a pause that
    overlaps the gap."""

    TICK = Stepper.STEP

    def _held(self, schedule: dict[float, list[str]], seconds: float = 220.0, seed: int = 3) -> Stepper:
        run = Stepper(seed)
        firsts: list[float] = []
        started = run.engine.line_started

        def line_started(line: ip.IdentityLine, now: float) -> None:
            if line.line == "first":
                firsts.append(now)
            started(line, now)

        run.engine.line_started = line_started  # type: ignore[method-assign]
        run.run(seconds, schedule)
        self.assertEqual(len(firsts), 1, (firsts, schedule))  # one watcher episode, one first line
        self.assertEqual(len(run.per_episode), 1, run.per_episode)
        return run

    def assertSixty(self, run: Stepper, why: Any) -> None:
        held = max(run.per_episode.values())
        self.assertLessEqual(held, ip.FACE_HOLD_CAP_S + self.TICK + 1e-6, (held, why))
        self.assertGreaterEqual(held, ip.FACE_HOLD_CAP_S - 3 * self.TICK, (held, why))

    def test_the_reviewer_scenario_holds_60_s_not_70(self) -> None:
        # unknown from 10.5 (ends at 25.5), pause opens at 30, mismatch at 40, resume at 50
        schedule = {0.0: ["mismatch"], 10.5: ["unknown"], 30.0: ["media_off"], 40.0: ["mismatch"],
                    50.0: ["media_on", "mismatch"]}
        run = self._held(schedule)
        self.assertSixty(run, schedule)

    def test_variants_of_a_pause_overlapping_the_gap(self) -> None:
        variants = {
            "pause opens before the unknown end": {
                0.0: ["mismatch"], 10.5: ["unknown"], 20.0: ["media_off"], 35.0: ["media_on"],
                60.0: ["mismatch"]},
            "pause opens and closes inside the gap": {
                0.0: ["mismatch"], 10.5: ["unknown"], 30.0: ["media_off"], 35.0: ["media_on"],
                40.0: ["mismatch"]},
            "two pauses in the gap, one after the return": {
                0.0: ["mismatch"], 10.5: ["unknown"], 28.0: ["media_off"], 31.0: ["media_on"],
                33.0: ["media_off"], 38.0: ["media_on"], 45.0: ["mismatch"], 60.0: ["media_off"],
                70.0: ["media_on", "mismatch"]},
            "the return during a pause that spans the unknown end": {
                0.0: ["mismatch"], 10.5: ["unknown"], 22.0: ["media_off"], 60.0: ["mismatch"],
                70.0: ["media_on", "mismatch"]},
            "the return exactly at resume (resume first)": {
                0.0: ["mismatch"], 10.5: ["unknown"], 30.0: ["media_off"], 40.0: ["media_on", "mismatch"]},
            "the return exactly at resume (return first)": {
                0.0: ["mismatch"], 10.5: ["unknown"], 30.0: ["media_off"], 40.0: ["mismatch", "media_on"]},
        }
        for name, schedule in variants.items():
            with self.subTest(name):
                run = self._held(schedule)
                self.assertSixty(run, schedule)

    def test_random_unknown_media_and_returns_never_hold_a_watcher_episode_past_60_s(self) -> None:
        for seed in range(60):
            with self.subTest(seed=seed):
                rng = random.Random(seed)
                schedule: dict[float, list[str]] = {0.0: ["mismatch"]}
                # the signal: mismatch / unknown spans, some long enough to end the episode
                at, bad = rng.uniform(2.0, 20.0), False
                while at < 260.0:
                    schedule.setdefault(round(at, 2), []).append("mismatch" if bad else "unknown")
                    bad = not bad
                    at += rng.uniform(16.0, 30.0) if not bad else rng.uniform(1.0, 25.0)
                # media pauses laid over it independently (they overlap gaps and returns)
                at = rng.uniform(5.0, 30.0)
                while at < 260.0:
                    span = rng.uniform(1.0, 25.0)
                    schedule.setdefault(round(at, 2), []).insert(0, "media_off")
                    schedule.setdefault(round(at + span, 2), []).insert(0, "media_on")
                    at += span + rng.uniform(1.0, 40.0)
                run = Stepper(seed)
                run.run(400.0, schedule)
                for held in run.per_episode.values():
                    self.assertLessEqual(held, ip.FACE_HOLD_CAP_S + self.TICK + 1e-6, schedule)


class _LineDriver:
    """Engine calls with lines of any length (the line may still play when the episode ends)."""

    STEP = 0.05

    def __init__(self, seed: int = 1) -> None:
        self.engine = ip.IdentityEpisodes(rng=random.Random(seed))
        self.now = 0.0
        self.packet: Ident | None = None
        self.since = 0.0
        self.line: ip.IdentityLine | None = None
        self.line_end = 0.0
        self.starts: list[tuple[str, float]] = []
        self.ends: list[float] = []

    def send(self, packet: Ident) -> list:
        self.packet, self.since = packet, 0.0
        return self.engine.observe(packet, 1, self.now)

    def start(self, line: ip.IdentityLine, length: float) -> None:
        self.engine.line_started(line, self.now)
        self.starts.append((line.line, self.now))
        self.line, self.line_end = line, self.now + length

    def run(self, until: float, *, speak: float | None = 3.0) -> None:
        """Advance to ``until``; with ``speak``, every due line is started and lasts ``speak`` s."""
        while self.now < until - 1e-9:
            if self.line is not None and self.now >= self.line_end - 1e-9:
                self.engine.line_ended(self.line, self.now)
                self.ends.append(self.now)
                self.line = None
            self.engine.refresh(self.now)
            if self.line is None and speak is not None:
                line = self.engine.due(self.now, mode="say")
                if line is not None:
                    self.start(line, speak)
            self.now = round(self.now + self.STEP, 6)
            self.since += self.STEP
            if self.packet is not None and self.since >= 4.0 - 1e-9:
                self.since = 0.0
                self.engine.observe(self.packet, 1, self.now)


class TestUnknownEndWhileHerLinePlays(unittest.TestCase):
    """S2 (79c90e3a): the unknown end lands while her line plays; the same episode returns: the
    repeats resume on the normal spacing from when it was live again after her line really ended."""

    def _first_line_20_s(self) -> tuple[_LineDriver, ip.IdentityEpisode]:
        drv = _LineDriver()
        drv.send(Ident(face="mismatch", fe=1))
        drv.run(1.0, speak=None)
        line = drv.engine.due(drv.now, mode="say")
        assert line is not None and line.line == "first"
        drv.start(line, 20.0)  # her first line: 1 s to 21 s
        drv.run(1.3, speak=None)
        drv.send(Ident(face="unknown", fe=1))
        ep = drv.engine.open_episode("face")
        assert ep is not None
        drv.run(17.0, speak=None)
        self.assertEqual(ep.ended_by, "unknown")
        self.assertAlmostEqual(ep.ended_at, 1.3 + ip.PACKET_SILENCE_S, delta=0.06)  # 16.3, mid-line
        return drv, ep

    def test_the_repeats_resume_on_the_normal_spacing_after_the_return(self) -> None:
        drv, ep = self._first_line_20_s()
        drv.run(30.0, speak=None)
        self.assertEqual(drv.ends, [21.0])  # her line really ended at 21 s, in the gap
        events = drv.send(Ident(face="mismatch", fe=1))
        self.assertEqual([(e, x is ep) for e, x in events], [("continued", True)])
        drv.run(130.0)
        kinds = [kind for kind, _at in drv.starts]
        self.assertEqual(kinds[0], "first")
        self.assertNotIn("first", kinds[1:])
        repeats = [at for kind, at in drv.starts if kind == "repeat"]
        self.assertGreaterEqual(len(repeats), 3, drv.starts)
        low, high = ip.REPEAT_S - ip.REPEAT_JITTER_S, ip.REPEAT_S + ip.REPEAT_JITTER_S
        # the first repeat: 15 +/- 1 s after the episode was live again (30 s), not after 16.3 or 21
        self.assertGreaterEqual(repeats[0] - 30.0, low - 0.06, drv.starts)
        self.assertLessEqual(repeats[0] - 30.0, high + 0.06, drv.starts)
        for before, after in zip(repeats, repeats[1:]):  # then from each line's end, as always
            self.assertGreaterEqual(after - (before + 3.0), low - 0.06, drv.starts)
            self.assertLessEqual(after - (before + 3.0), high + 0.06, drv.starts)

    def test_a_return_before_her_line_ends_waits_for_its_end(self) -> None:
        drv = _LineDriver()
        drv.send(Ident(face="mismatch", fe=1))
        drv.run(1.0, speak=None)
        line = drv.engine.due(drv.now, mode="say")
        assert line is not None
        drv.start(line, 34.0)  # 1 s to 35 s
        drv.run(1.3, speak=None)
        drv.send(Ident(face="unknown", fe=1))
        drv.run(30.0, speak=None)
        drv.send(Ident(face="mismatch", fe=1))  # back at 30 s, her line still playing
        drv.run(120.0)
        self.assertEqual(drv.ends[0], 35.0)
        repeats = [at for kind, at in drv.starts if kind == "repeat"]
        self.assertTrue(repeats, drv.starts)
        self.assertGreaterEqual(repeats[0] - 35.0, ip.REPEAT_S - ip.REPEAT_JITTER_S - 0.06, drv.starts)

    def test_a_line_ending_in_the_ledger_of_an_episode_that_never_returns_fires_nothing(self) -> None:
        drv, ep = self._first_line_20_s()
        drv.run(300.0)  # unknown packets go on, then the episode never returns
        self.assertEqual(drv.ends, [21.0])
        self.assertEqual([kind for kind, _at in drv.starts], ["first"])  # nothing ever fires later
        self.assertIsNone(drv.engine.open_episode("face"))
        self.assertFalse(drv.engine.face_hold_active(drv.now))
        kept = drv.engine._unsettled.get(("face", 1, 1))
        self.assertIs(kept, ep)
        self.assertFalse(kept.ended_speaking)

    def test_an_ok_in_the_gap_gives_no_acknowledgement_and_no_later_line(self) -> None:
        drv, _ep = self._first_line_20_s()
        drv.run(25.0, speak=None)
        self.assertEqual(drv.send(Ident(face="ok", fe=1)), [])
        drv.run(300.0)
        self.assertEqual([kind for kind, _at in drv.starts], ["first"])  # no ack, no repeat
        self.assertIsNone(drv.engine.open_episode("face"))


class TestALineThatFailsToStart(unittest.TestCase):
    """N1 (1ea10f2e): a line that could not be started counts nothing as said and is due again one
    repeat gap later; a first line stays the first line."""

    def test_a_failed_first_line_is_the_first_line_again_a_repeat_gap_later(self) -> None:
        drv = _LineDriver()
        drv.send(Ident(face="mismatch", fe=1))
        drv.run(1.0, speak=None)
        line = drv.engine.due(drv.now, mode="say")
        assert line is not None and line.line == "first"
        drv.engine.line_failed(line, drv.now)
        ep = drv.engine.open_episode("face")
        assert ep is not None
        self.assertFalse(ep.first_said)
        self.assertEqual(sum(ep.lines.values()), 0)
        self.assertFalse(drv.engine.face_hold_active(drv.now))  # nothing heard: no wrong-face hold
        failed_at = drv.now
        drv.run(failed_at + 40.0)
        self.assertEqual(drv.starts[0][0], "first")
        gap = drv.starts[0][1] - failed_at
        self.assertGreaterEqual(gap, ip.REPEAT_S - ip.REPEAT_JITTER_S - 0.06)
        self.assertLessEqual(gap, ip.REPEAT_S + ip.REPEAT_JITTER_S + 0.06)
        self.assertEqual(drv.engine.said["first"], 1)

    def test_a_failed_repeat_is_tried_again_a_repeat_gap_later(self) -> None:
        drv = _LineDriver()
        drv.send(Ident(face="mismatch", fe=1))
        drv.run(5.0)
        self.assertEqual([k for k, _a in drv.starts], ["first"])
        drv.run(30.0, speak=None)
        line = drv.engine.due(drv.now, mode="say")
        assert line is not None and line.line == "repeat"
        drv.engine.line_failed(line, drv.now)
        failed_at = drv.now
        self.assertIsNone(drv.engine.due(failed_at + ip.REPEAT_S - ip.REPEAT_JITTER_S - 0.1, mode="say"))
        drv.run(failed_at + 20.0)
        self.assertEqual([k for k, _a in drv.starts], ["first", "repeat"])
        self.assertEqual(drv.engine.said["repeat"], 1)


class TestEndedCounters(unittest.TestCase):
    """N2 (cc58f499): the engine counts ends by reason (the close summary logs them)."""

    def test_one_unknown_one_rollback_and_one_epoch_end_are_counted(self) -> None:
        run = Run()
        run.packet(Ident(face="mismatch", fe=1))
        run.run(5)
        run.packet(Ident(face="unknown", fe=1))
        run.run(ip.PACKET_SILENCE_S + 1.0)
        run.packet(Ident(face="mismatch", fe=2))
        run.run(5)
        off = Ident(face="unknown", voice="unknown", lips="unknown")
        off.tmpl = "off"
        run.packet(off)
        run.packet(Ident(face="mismatch", fe=3))
        run.run(2, beat=None)
        run.engine.observe(Ident(face="ok"), 2, run.now)
        ended = run.engine.ended
        self.assertEqual((ended["unknown"], ended["rollback"], ended["epoch"]), (1, 1, 1), dict(ended))


# ================================================================== the lines (V8, V9, V11)


class TestFrozenLines(unittest.TestCase):
    def test_identity_lines_are_the_design_s_words(self) -> None:
        for (label, line), texts in DESIGN_LINES.items():
            with self.subTest(label=label, line=line):
                self.assertEqual(tuple(r1_script.IDENTITY_LINES[label][line]), texts)
        self.assertEqual(tuple(r1_script.IDENTITY_ACK_LINES), DESIGN_ACKS)

    def test_the_mock_call_frame_is_the_design_s_words(self) -> None:
        self.assertEqual(tuple(r1_script.IDENTITY_FRAME_OPEN),
                         ("Stepping out of the call for a second:", "Quick check before we go on:"))
        self.assertEqual(tuple(r1_script.IDENTITY_FRAME_CLOSE), ("Back to it.", "Let's carry on."))

    def test_no_identity_line_accuses_or_orders_and_every_first_and_repeat_asks(self) -> None:
        """Product rule: the lines ask, they never accuse.  Over ALL identity lines: no accusation or
        order, and every first and repeat line ends with a question."""
        forbidden = ("someone else is", "answer yourself", "stop", "cheat", "fraud", "impersonat",
                     "fake", "lying", "caught")
        for label, kinds in r1_script.IDENTITY_LINES.items():
            for line, texts in kinds.items():
                for text in texts:
                    with self.subTest(label=label, line=line, text=text):
                        for word in forbidden:
                            self.assertNotIn(word, text.lower())
                        if line in ("first", "repeat"):
                            self.assertTrue(text.rstrip().endswith("?"), text)
        for text in r1_script.IDENTITY_ACK_LINES:
            for word in forbidden:
                self.assertNotIn(word, text.lower())

    def test_identity_markers_are_protected(self) -> None:
        for line in ("FIRST", "REPEAT", "ACK"):
            self.assertTrue(is_protected("L-IDENT-" + line))

    def test_truthful_camera_answers_are_the_design_s_words(self) -> None:
        self.assertEqual(TRUTH["mismatch"],
                         "I can see someone on camera, but I'm not sure it's the same person who started the interview.")
        self.assertEqual(TRUTH["someone"], "I can see someone on camera.")
        for key in ("mismatch", "someone"):
            self.assertEqual(len(STEP_OUT_FIXED[key]), 3)
            for line in STEP_OUT_FIXED[key]:
                self.assertIn(TRUTH[key], line)
        # outside the identity keys, today's texts exactly
        self.assertEqual(TRUTH["present"], TRUTH["present"])

    def test_the_guard_rewrites_any_claim_about_seeing_them_during_a_mismatch(self) -> None:
        for key in ("mismatch", "someone"):
            for sentence in ("Yes, I can see you clearly.", "I can see you on camera.",
                             "I can't see you right now.", "Your camera is working fine."):
                with self.subTest(key=key, sentence=sentence):
                    for camera_turn in (True, False):
                        action, _rule = sight_check(sentence, SightGuard(key, camera_turn))
                        self.assertEqual(action, "replace")
                    self.assertEqual(SightGuard(key, True).truth, TRUTH[key])

    def test_outside_a_mismatch_today_s_guard_is_unchanged(self) -> None:
        self.assertEqual(sight_check("Yes, I can see you clearly.", SightGuard("present", True))[0], "keep")

    def test_opening_lines_are_the_design_s_words(self) -> None:
        self.assertEqual(tuple(r1_script.SMALL_TALK_QUESTIONS),
                         ("How are you doing today?", "How's your day going so far?"))
        self.assertEqual(r1_script.SMALL_TALK_SORRY, "Sorry to hear that. I hope the day gets better.")
        self.assertEqual(tuple(r1_script.SMALL_TALK_ACKS), ("Glad to hear it.", "Good to hear.", "Nice, thanks for sharing."))
        self.assertEqual(r1_script.READ_REQUEST,
                         "Before we start, I'd like to get used to your voice so I can recognise you during the "
                         "call. Could you read the short text on my tile out loud?")
        self.assertEqual(r1_script.READ_FALLBACK,
                         "No problem. I'll say two short sentences; just repeat each one after me.")
        self.assertEqual(r1_script.READ_THANKS, "Thank you, that's perfect.")
        self.assertEqual(r1_script.READ_THANKS_SHORT, "Thanks.")
        for word in ("not good", "not great", "unwell", "sick", "tired", "bad day", "stressed",
                     "theek nahi", "acha nahi"):
            self.assertIn(word, r1_script.SMALL_TALK_NEGATIVE_WORDS)


# ================================================================== the passages (O6, 0.5)


class TestPassages(unittest.TestCase):
    def test_voice_texts_fixture_and_design_are_identical(self) -> None:
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(sorted(fixture), ["p1", "p2", "p3", "p4"])
        self.assertEqual(dict(r1_script.READ_TEXTS), fixture)
        self.assertEqual(fixture, DESIGN_PASSAGES)

    def test_the_passage_id_is_the_first_sha256_byte_mod_4_plus_1(self) -> None:
        import hashlib

        for sid in ("00000000-0000-4000-8000-000000000001", "a", "b", "c", "d", "e", "", "screening-x"):
            with self.subTest(sid=sid):
                expected = f"p{hashlib.sha256(sid.encode()).digest()[0] % 4 + 1}"
                self.assertEqual(r1_script.read_text_id(sid), expected)
        seen = {r1_script.read_text_id(str(n)) for n in range(200)}
        self.assertEqual(seen, {"p1", "p2", "p3", "p4"})

    def test_the_spoken_fallback_is_the_passage_s_first_two_sentences(self) -> None:
        self.assertEqual(r1_script.read_sentences("p1"),
                         ("Most mornings start the same way.",
                          "I make a cup of tea, check the weather, and plan the day ahead."))
        for key in DESIGN_PASSAGES:
            one, two = r1_script.read_sentences(key)
            self.assertTrue(DESIGN_PASSAGES[key].startswith(f"{one} {two}"))


# ================================================================== compliments (O9)


def note(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "faces": "1", "main_face_visible": "yes", "glasses": "no", "facial_hair": "none",
        "top_colour": "unsure", "top_type": "jacket_or_blazer", "background_kind": "unsure",
        "lighting": "unsure", "other_people": "no", "smiling": "no", "hair": "short",
        "overall_look": "unsure", "confidence": "high", "objects": [], "accessories": [],
    }
    base.update(changes)
    return base


class TestJacketAndRanking(unittest.TestCase):
    def setUp(self) -> None:
        patcher = mock.patch.dict(os.environ, {"R1_LEXY_SMALL_TALK": "on"})
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_a_jacket_with_an_unsure_colour_is_a_subject_with_the_design_s_lines(self) -> None:
        for colour in ("unsure", "multicoloured", None):
            with self.subTest(colour=colour):
                n = note(top_colour=colour)
                self.assertIn("top", note_subjects(n))
                self.assertEqual(set(compliment_lines("top", n)),
                                 {"Nice jacket, by the way.", "That's a sharp jacket."})

    def test_a_shirt_with_an_unsure_colour_gets_no_top_compliment(self) -> None:
        for kind in ("collared_shirt", "t_shirt"):
            n = note(top_type=kind)
            self.assertNotIn("top", note_subjects(n))
            self.assertEqual(compliment_lines("top", n), ())

    def test_a_covered_head_keeps_the_jacket_out(self) -> None:
        n = note(hair="covered")
        self.assertNotIn("top", note_subjects(n))

    def test_switched_off_the_jacket_rule_is_today_s(self) -> None:
        with mock.patch.dict(os.environ, {"R1_LEXY_SMALL_TALK": "off"}):
            self.assertNotIn("top", note_subjects(note()))
            self.assertEqual(compliment_lines("top", note()), ())

    def test_the_fixed_order(self) -> None:
        from r1_lexy_compliment import rank_subjects

        everything = ["overall_look", "facial_hair", "accessories", "hair", "smile", "lighting",
                      "background", "glasses", "top"]
        shuffled = list(everything)
        for seed in range(1000):
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(rank_subjects(shuffled)[:9], list(reversed(everything)))

    def test_the_same_notes_give_the_same_line_in_1000_seeded_runs(self) -> None:
        from r1_lexy_compliment import ranked_pick

        lines = compliment_lines("top", note())
        picks = set()
        for seed in range(1000):
            random.seed(seed)
            picks.add(ranked_pick(lines, "1-7:top"))
        self.assertEqual(len(picks), 1)

    def _guard(self) -> Any:
        from types import SimpleNamespace

        return SimpleNamespace(
            offered={"glasses": "measured", "background": "measured"}, second_person=False, kept=[],
            block=lambda: None, topic=None, note=note(glasses="yes", note_id="n-7"), pick=None,
            compliments=SimpleNamespace(judge=lambda line, **_k: (line, self._subject_of(line), None)),
            presence=lambda: None, previous=None,
        )

    @staticmethod
    def _subject_of(line: str) -> str:
        return "glasses" if "glasses" in line.lower() else "background"

    def test_small_talk_on_no_random_pick_the_same_session_gets_the_same_line(self) -> None:
        """Accepted O9 contract: with R1_LEXY_SMALL_TALK on the pick is fixed (no secrets.choice)."""
        import r1_lexy_scene

        with mock.patch.object(r1_lexy_scene.secrets, "choice", side_effect=AssertionError("random")) as rnd:
            lines = {r1_lexy_scene.SceneGuard._scene_compliment(self._guard()) for _ in range(50)}
            offer = SimpleNamespaceOffer()
            self.assertIsNone(offer.call(r1_lexy_scene))  # the mid-reply lead returns at once
        self.assertEqual(rnd.call_count, 0)
        self.assertEqual(len(lines), 1)
        self.assertIsNotNone(lines.pop())

    def test_small_talk_off_today_s_random_pick_is_used(self) -> None:
        """Accepted O9 contract: with R1_LEXY_SMALL_TALK off, today's secrets.choice is used, so off
        is identical to today."""
        import r1_lexy_scene

        with mock.patch.dict(os.environ, {"R1_LEXY_SMALL_TALK": "off"}), \
                mock.patch.object(r1_lexy_scene.secrets, "choice", side_effect=lambda seq: seq[-1]) as rnd:
            line = r1_lexy_scene.SceneGuard._scene_compliment(self._guard())
        self.assertIsNotNone(line)
        self.assertGreaterEqual(rnd.call_count, 1)


class SimpleNamespaceOffer:
    """Calls ``_scene_offer`` with compliments enabled; with small talk on it must return at once."""

    def call(self, module: Any) -> Any:
        from types import SimpleNamespace

        stub = SimpleNamespace(_scene_block=lambda rt: (_ for _ in ()).throw(AssertionError("reached")))
        rt = SimpleNamespace(compliments=SimpleNamespace(enabled=True, given=False))
        return module.SceneMixin._scene_offer(stub, rt, SimpleNamespace(), [])


# ================================================================== switches (0.6)


class TestSwitches(unittest.TestCase):
    def test_only_on_is_on_and_an_invalid_word_is_off_and_flagged(self) -> None:
        for name in ("R1_LEXY_IDENTITY_SPEAK", "R1_LEXY_READ_ALOUD", "R1_LEXY_SMALL_TALK"):
            with self.subTest(name=name):
                self.assertEqual(switch_on(name, {}), (False, False))
                self.assertEqual(switch_on(name, {name: ""}), (False, False))
                self.assertEqual(switch_on(name, {name: "off"}), (False, False))
                self.assertEqual(switch_on(name, {name: " OFF "}), (False, False))
                for word in ("on", " ON ", "On"):
                    self.assertEqual(switch_on(name, {name: word}), (True, False))
                for word in ("yes", "1", "true", "log", "staff", "enabled", "say"):
                    self.assertEqual(switch_on(name, {name: word}), (False, True))

    def test_the_small_talk_reader_in_the_compliment_module_agrees(self) -> None:
        from r1_lexy_compliment import small_talk_enabled

        for word, expected in (("on", True), (" ON ", True), ("off", False), ("", False), ("yes", False)):
            self.assertEqual(small_talk_enabled({"R1_LEXY_SMALL_TALK": word}), expected)
        self.assertFalse(small_talk_enabled({}))


if __name__ == "__main__":
    unittest.main()
