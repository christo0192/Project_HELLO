"""Independent tests for Lexy's face-missing episodes: the pure parts.

Written from the specification (design v3 B/D/F/G, its challenge, ``briefs/pr7-notes.md``, the PR 5
and PR 6 briefs) and the code's public behaviour, not from the builder's tests:

* the timing engine (``r1_face_presence.FaceEpisodes``) as tables over an injected clock;
* the log-only driver and the packet statistics;
* the seams with the API (the presence packet the API really builds, the utterance body the route
  really validates, the ``session_facts`` count key the assessment really reads);
* the line pool's checks, picker and fixed lines;
* the switches, the protected markers and the retry rule;
* phone isolation (module-level import closure of every phone-loaded module).

No LiveKit SDK, no network, no audio.
"""
from __future__ import annotations

import ast
import asyncio
import json
import os
import random
import re
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_face_episode  # noqa: E402
import r1_face_lines  # noqa: E402
from r1_face_episode import (  # noqa: E402
    FACE_AGAIN_MARKER,
    FACE_MARKER,
    POST_RETRY_DELAYS,
    TEXT_LIMIT,
    UTTERANCE_KIND,
    face_end_seconds,
    face_switch,
    is_protected,
    retry_post,
)
from r1_face_lines import (  # noqa: E402
    FIXED_LINES,
    KIND_COUNTS,
    FaceLinePool,
    line_problem,
    step1_sight,
)
from r1_face_presence import (  # noqa: E402
    BACK_HOLD_S,
    CONTINUE_S,
    FIRST_WAIT_S,
    REPEAT_JITTER_S,
    REPEAT_S,
    STALLED_LINE_S,
    UNKNOWN_SETTLE_S,
    FaceEpisodes,
    FaceLogDriver,
    PacketStats,
)
from r1_lexy_sight import SIGHT_MAX_PACKET_BYTES, parse_presence, parse_presence_packet  # noqa: E402
from r1_replies import session_facts_event  # noqa: E402

# The route's own patterns (wt-0219 app/api/src/routes/r1-integrity-utterances.ts).
ROUTE_EPISODE_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")
ROUTE_BOT_KINDS = (
    "face_first", "face_repeat", "face_past", "face_answer", "face_ack", "video_stopped",
    "second_person_ask", "step_out",
)
ROUTE_SOURCES = ("generated", "fixed", "frozen")


# =============================================================================== the engine


class Line:
    """Drives one engine the way the session does: a line starts when due and lasts ``seconds``."""

    def __init__(self, seed: int = 7) -> None:
        self.engine = FaceEpisodes(rng=random.Random(seed))
        self.said: list[tuple[float, str, int]] = []  # (start, kind, episode number)

    def say(self, kind: str, now: float, seconds: float) -> float:
        ep = self.engine.open_episode()
        self.said.append((now, kind, ep.number if ep else -1))
        self.engine.line_started(kind, now)
        self.engine.line_ended(kind, now + seconds)
        return now + seconds


class TestEngineFirstLine(unittest.TestCase):
    def test_absent_opens_an_episode_and_the_first_line_is_due_at_once_when_quiet(self) -> None:
        e = FaceEpisodes(rng=random.Random(1))
        self.assertIsNone(e.step(0.0))
        self.assertEqual(e.observe("absent", 10.0, wire="1-1"), "opened")
        self.assertTrue(e.hold_due())
        self.assertEqual(e.step(10.0, busy=False), "first")
        self.assertEqual(e.wake_in(10.0), 0.0)

    def test_busy_waits_for_a_pause_at_most_one_second_then_cuts_in(self) -> None:
        # (time after the absent packet, busy?, expected)
        table = [
            (0.0, True, None), (0.5, True, None), (0.99, True, None),
            (FIRST_WAIT_S, True, "first"), (1.5, True, "first"),
        ]
        for at, busy, expected in table:
            with self.subTest(at=at, busy=busy):
                e = FaceEpisodes(rng=random.Random(1))
                e.observe("absent", 100.0)
                self.assertEqual(e.step(100.0 + at, busy=busy), expected)
        e = FaceEpisodes(rng=random.Random(1))
        e.observe("absent", 100.0)
        self.assertIsNone(e.step(100.3, busy=True))
        self.assertEqual(e.step(100.31, busy=False), "first")  # the pause came first: at once

    def test_unknown_and_stalled_never_open_an_episode(self) -> None:
        e = FaceEpisodes(rng=random.Random(1))
        for at, key in enumerate(["present", "unknown", "stalled", "unknown", "present", "garbage"]):
            self.assertIsNone(e.observe(key, float(at)))
        for at in range(6, 120):
            self.assertIsNone(e.step(float(at)))
        self.assertIsNone(e.open_episode())
        self.assertEqual(e.episodes, 0)
        self.assertFalse(e.hold_due())

    def test_face_back_before_she_spoke_gives_the_past_line_and_the_episode_ends_after_it(self) -> None:
        e = FaceEpisodes(rng=random.Random(1))
        e.observe("absent", 0.0)
        e.observe("present", 0.4)
        self.assertEqual(e.step(0.4, busy=False), "past")
        e.line_started("past", 0.4)
        self.assertTrue(e.open_episode().first_said)
        e.line_ended("past", 4.0)
        self.assertIsNone(e.open_episode())
        self.assertEqual(e.episode.ended_by, "past")
        for at in (4.5, 6.0, 30.0):
            self.assertIsNone(e.step(at))  # no thank-you after a past line


class TestEngineRepeats(unittest.TestCase):
    def test_repeat_is_due_10_plus_or_minus_1_s_after_the_end_of_her_previous_line(self) -> None:
        for seed in range(40):
            with self.subTest(seed=seed):
                run = Line(seed)
                run.engine.observe("absent", 0.0)
                self.assertEqual(run.engine.step(0.0), "first")
                end = run.say("first", 0.0, 3.7)  # how long a line plays changes nothing
                gap = run.engine.open_episode().repeat_gap
                self.assertGreaterEqual(gap, REPEAT_S - REPEAT_JITTER_S)
                self.assertLessEqual(gap, REPEAT_S + REPEAT_JITTER_S)
                self.assertIsNone(run.engine.step(end + REPEAT_S - REPEAT_JITTER_S - 0.01))
                self.assertIsNone(run.engine.step(end + gap - 0.01))
                self.assertEqual(run.engine.step(end + gap), "repeat")
                self.assertAlmostEqual(run.engine.wake_in(end + 1.0), gap - 1.0, places=6)

    def test_a_repeat_waits_for_a_pause_at_most_one_second(self) -> None:
        run = Line(3)
        run.engine.observe("absent", 0.0)
        end = run.say("first", 0.0, 3.0)
        due = end + run.engine.open_episode().repeat_gap
        self.assertIsNone(run.engine.step(due + 0.5, busy=True))
        self.assertEqual(run.engine.step(due + FIRST_WAIT_S, busy=True), "repeat")

    def test_a_two_minute_absence_has_no_cap_and_steady_gaps(self) -> None:
        run = Line(11)
        run.engine.observe("absent", 0.0)
        now, ends = 0.0, []
        while now <= 120.0:
            kind = run.engine.step(now)
            if kind is not None:
                self.assertIn(kind, ("first", "repeat"))
                ends.append(run.say(kind, now, 3.0))
            now = round(now + 0.05, 2)
        kinds = [kind for _at, kind, _n in run.said]
        self.assertEqual(kinds[0], "first")
        self.assertEqual(set(kinds[1:]), {"repeat"})
        # 120 s with 3 s lines and 9-11 s gaps: 9 or 10 lines in all, never fewer (no cap)
        self.assertGreaterEqual(len(kinds), 9)
        self.assertLessEqual(len(kinds), 11)
        starts = [at for at, _k, _n in run.said]
        for previous_end, start in zip(ends, starts[1:]):
            self.assertGreaterEqual(start - previous_end, REPEAT_S - REPEAT_JITTER_S - 0.06)
            self.assertLessEqual(start - previous_end, REPEAT_S + REPEAT_JITTER_S + 0.06)
        self.assertEqual({n for _a, _k, n in run.said}, {1})  # one episode throughout


class TestEngineBackAndAgain(unittest.TestCase):
    def setUp(self) -> None:
        self.run = Line(5)
        self.run.engine.observe("absent", 0.0, wire="4-1")
        self.end = self.run.say("first", 0.0, 3.0)

    def test_thanks_only_after_one_second_back(self) -> None:
        e = self.run.engine
        e.observe("present", 5.0)
        self.assertIsNone(e.step(5.0))
        self.assertIsNone(e.step(5.0 + BACK_HOLD_S - 0.01))
        self.assertEqual(e.step(5.0 + BACK_HOLD_S), "ack")

    def test_a_flicker_under_one_second_gets_nothing_and_the_episode_goes_on(self) -> None:
        e = self.run.engine
        e.observe("present", 5.0)
        self.assertIsNone(e.step(5.8))
        e.observe("absent", 5.8)
        self.assertEqual(e.episodes, 1)
        self.assertIsNotNone(e.open_episode())
        due = self.end + e.open_episode().repeat_gap
        self.assertIsNone(e.step(due - 0.01))
        self.assertEqual(e.step(due), "repeat")

    def test_lost_again_within_3_s_of_the_thanks_is_the_same_episode_and_a_line_at_once(self) -> None:
        e = self.run.engine
        e.observe("present", 5.0)
        ack_end = self.run.say("ack", 6.0, 1.5)
        self.assertIsNone(e.open_episode())
        self.assertEqual(e.observe("absent", ack_end + CONTINUE_S - 0.01, wire="4-2"), "continued")
        ep = e.open_episode()
        self.assertEqual(ep.number, 1)
        self.assertEqual(ep.episode_id, "4-1")  # the id is stable within the episode
        self.assertTrue(e.hold_due())
        self.assertEqual(e.step(ack_end + CONTINUE_S - 0.01), "repeat")

    def test_lost_again_after_3_s_is_a_new_episode_with_a_new_id(self) -> None:
        e = self.run.engine
        e.observe("present", 5.0)
        ack_end = self.run.say("ack", 6.0, 1.5)
        self.assertEqual(e.observe("absent", ack_end + CONTINUE_S + 0.01, wire="4-2"), "opened")
        ep = e.open_episode()
        self.assertEqual(ep.number, 2)
        self.assertEqual(ep.episode_id, "4-2")
        self.assertEqual(e.step(ack_end + CONTINUE_S + 0.01), "first")

    def test_lost_again_within_3_s_of_a_past_line_is_also_a_line_at_once(self) -> None:
        e = FaceEpisodes(rng=random.Random(2))
        e.observe("absent", 0.0)
        e.observe("present", 0.5)
        e.line_started("past", 0.5)
        e.line_ended("past", 3.5)
        self.assertEqual(e.observe("absent", 5.0), "continued")
        self.assertEqual(e.step(5.0), "repeat")

    def test_without_a_wire_episode_the_ids_are_ours_and_unique(self) -> None:
        e = FaceEpisodes(rng=random.Random(2))
        ids = []
        at = 0.0
        for _ in range(3):
            e.observe("absent", at)
            ids.append(e.open_episode().episode_id)
            e.line_started("first", at)
            e.line_ended("first", at + 2)
            e.observe("present", at + 3)
            e.line_started("ack", at + 4)
            e.line_ended("ack", at + 5)
            at += 20
        self.assertEqual(len(set(ids)), 3)
        for value in ids:
            self.assertRegex(value, ROUTE_EPISODE_ID)


class TestEngineCannotCheck(unittest.TestCase):
    def setUp(self) -> None:
        self.run = Line(9)
        self.run.engine.observe("absent", 0.0)
        self.end = self.run.say("first", 0.0, 3.0)

    def test_stalled_pauses_repeats_and_says_the_stalled_line_once_after_10_s(self) -> None:
        e = self.run.engine
        e.observe("stalled", 4.0)
        self.assertIsNone(e.step(4.0 + STALLED_LINE_S - 0.01))  # no repeat while stalled
        self.assertEqual(e.step(4.0 + STALLED_LINE_S), "stalled")
        self.run.say("stalled", 4.0 + STALLED_LINE_S, 3.0)
        # Review of #649, B2 (ruling 2026-12-18): no repeat and no second stalled line, but a stall
        # that goes on settles UNKNOWN_SETTLE_S after the stalled line ends (17.0 + 20 = 37.0).
        for at in (20.0, 30.0, 36.9):
            self.assertIsNone(e.step(at))  # once per episode, no repeats either
        self.assertIsNotNone(e.open_episode())
        self.assertEqual(e.step(37.0), "settle")

    def test_unknown_for_20_s_settles_and_ends_the_episode(self) -> None:
        e = self.run.engine
        e.observe("unknown", 4.0)
        self.assertIsNone(e.step(4.0 + UNKNOWN_SETTLE_S - 0.01))
        self.assertEqual(e.step(4.0 + UNKNOWN_SETTLE_S), "settle")
        self.run.say("settle", 24.0, 1.0)
        self.assertIsNone(e.open_episode())
        self.assertEqual(e.episode.ended_by, "unknown")

    def test_absent_after_stalled_picks_the_repeat_clock_back_up(self) -> None:
        e = self.run.engine
        e.observe("stalled", 4.0)
        e.observe("absent", 30.0)
        self.assertEqual(e.step(30.0), "repeat")  # the 10 s from her last line are long past


class TestPacketStats(unittest.TestCase):
    def test_gaps_within_an_epoch_new_epochs_and_old_seqs(self) -> None:
        stats = PacketStats()
        table = [((1, 1), 0), ((1, 2), 0), ((1, 5), 2), ((1, 5), 0), ((1, 4), 0), ((2, 1), 0), ((2, 3), 1)]
        for (epoch, seq), lost in table:
            self.assertEqual(stats.note(epoch, seq, 0.0, None), lost, (epoch, seq))
        self.assertEqual(stats.missing, 3)
        self.assertEqual(stats.gaps, 2)
        self.assertEqual(stats.packets, 7)
        self.assertAlmostEqual(stats.loss_pct, 100 * 3 / 10)


class TestLogDriver(unittest.TestCase):
    def test_it_logs_would_speak_with_closed_fields_and_never_touches_speech(self) -> None:
        clock = [0.0]
        state = ["absent"]
        events: list[tuple[str, dict]] = []
        driver = FaceLogDriver(
            clock=lambda: clock[0], state=lambda: state[0], agent_speaking=lambda: True,
            user_speaking=lambda: False, log=lambda kind, **meta: events.append((kind, meta)),
            rng=random.Random(1),
        )
        driver.on_packet("absent", 0.0, "9-1", 1400)
        self.assertEqual([k for k, _m in events], [])  # she is speaking: it waits for a pause
        for step in range(1, 200):
            clock[0] = step * 0.25
            driver.tick()
        would = [meta for kind, meta in events if kind == "r1_face_would_speak"]
        self.assertGreaterEqual(len(would), 4)
        first = would[0]
        self.assertEqual(first["error_category"], "first")
        self.assertEqual(first["schema"], "9-1")
        self.assertEqual(first["rejection_reason"], "agent")
        self.assertAlmostEqual(first["duration_sec"], FIRST_WAIT_S, places=3)
        self.assertEqual(first["option_count"], 1400)
        self.assertEqual({m["error_category"] for m in would[1:]}, {"repeat"})
        for meta in would:
            self.assertTrue(set(meta) <= {"error_category", "schema", "duration_sec", "option_count",
                                          "rejection_reason"})
        driver.summary(PacketStats())
        self.assertIn("r1_face_summary", {kind for kind, _m in events})


# =============================================================================== the seams


def api_presence_packet(presence: dict[str, Any]) -> bytes:
    """``r1LexyPresencePacket`` of wt-0219 ``lib/r1/meet/media-ports.ts``, key for key."""
    body: dict[str, Any] = {
        "v": 1, "kind": "presence", "epoch": presence["epoch"], "seq": presence["seq"],
        "face": presence["face"], "faces": presence["faces"], "video": presence["video"],
        "why": presence["why"], "absent_ms": presence["absent_ms"],
    }
    fet = presence.get("face_every_time")
    if fet is not None:
        body.update(face_mode=fet["face_mode"], episode=fet["episode"], machine=fet["machine"])
    return json.dumps(body, separators=(",", ":")).encode()


class TestSeamPresencePacket(unittest.TestCase):
    """(a) The packet the API relays versus what the voice receiver requires."""

    BASE = {"epoch": 3, "seq": 41, "face": "absent", "faces": 0, "video": "on", "why": "ok", "absent_ms": 1400}

    def test_mode_off_the_packet_is_slice_1_and_carries_no_face_mode(self) -> None:
        parsed = parse_presence_packet(api_presence_packet(dict(self.BASE)))
        self.assertIsNotNone(parsed)
        self.assertIsNone(parsed[3].face_mode)
        self.assertEqual(parse_presence(api_presence_packet(dict(self.BASE)))[2].key, "absent")

    def test_mode_on_the_api_sends_nulls_for_a_missing_episode_and_machine(self) -> None:
        for mode in ("log", "say"):
            with self.subTest(mode=mode):
                data = api_presence_packet(
                    {**self.BASE, "face_every_time": {"face_mode": mode, "episode": None, "machine": None}}
                )
                parsed = parse_presence_packet(data)
                self.assertIsNotNone(parsed)
                extras = parsed[3]
                self.assertEqual(extras.face_mode, mode)
                self.assertIsNone(extras.episode)
                self.assertIsNone(extras.machine)
                self.assertEqual(extras.dropped, 0)

    def test_the_api_s_largest_packet_fits_and_parses(self) -> None:
        # The API's own bounds (wire.ts r1IntegrityPresenceSchema + r1LexyPresenceFaceFieldsSchema).
        largest = {
            "epoch": 1_000_000, "seq": 2_000_000_000, "face": "unknown", "faces": 32,
            "video": "unknown", "why": "speaker_view", "absent_ms": 86_400_000,
            "face_every_time": {"face_mode": "say", "episode": "999999-999999", "machine": "a" * 32},
        }
        data = api_presence_packet(largest)
        self.assertLessEqual(len(data), SIGHT_MAX_PACKET_BYTES)
        parsed = parse_presence_packet(data)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed[3].episode, "999999-999999")
        self.assertEqual(parsed[3].machine, "a" * 32)
        smallest = {**largest, "epoch": 1, "seq": 1, "faces": 0, "absent_ms": 0}
        self.assertIsNotNone(parse_presence_packet(api_presence_packet(smallest)))

    def test_every_value_the_api_enum_allows_is_accepted(self) -> None:
        for face in ("present", "absent", "unknown"):
            for video in ("on", "stalled", "unknown"):
                for why in ("ok", "speaker_view", "lag", "stalled"):
                    data = api_presence_packet({**self.BASE, "face": face, "video": video, "why": why})
                    self.assertIsNotNone(parse_presence_packet(data), (face, video, why))

    def test_the_api_s_episode_is_also_a_valid_utterance_episode_id(self) -> None:
        for episode in ("1-1", "999999-999999", "0-0"):
            self.assertRegex(episode, ROUTE_EPISODE_ID)

    def test_two_faces_present_is_present(self) -> None:
        parsed = parse_presence_packet(api_presence_packet({**self.BASE, "face": "present", "faces": 2}))
        self.assertEqual(parsed[2].key, "present")


def route_body_problem(body: Any, now_iso_ok: bool = True) -> str | None:
    """A mirror of the route's strict zod schema (``r1IntegrityUtterancesSchema``): the field it
    would name in its 400, or None when it accepts the body."""
    uuid = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
    iso = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$")
    if not isinstance(body, dict) or set(body) != {"session_id", "rows"}:
        return "body"
    if not isinstance(body["session_id"], str) or not uuid.match(body["session_id"]):
        return "session_id"
    rows = body["rows"]
    if not isinstance(rows, list) or not 1 <= len(rows) <= 20:
        return "rows"
    if len({row.get("transcript_turn_index") for row in rows if isinstance(row, dict)}) != len(rows):
        return "rows"
    common = {"episode_id", "flag_id", "transcript_turn_index", "spoken_at", "played_ms", "interrupted"}

    def whole(value: Any, low: int, high: int) -> bool:
        return isinstance(value, int) and not isinstance(value, bool) and low <= value <= high

    for row in rows:
        if not isinstance(row, dict):
            return "rows"
        speaker = row.get("speaker")
        allowed = common | {"speaker", "kind"} | ({"text", "source"} if speaker == "bot" else set())
        if speaker not in ("bot", "candidate") or not set(row) <= allowed:
            return "rows"
        if not isinstance(row.get("episode_id"), str) or not ROUTE_EPISODE_ID.match(row["episode_id"]):
            return "episode_id"
        if row.get("flag_id") is not None and not (isinstance(row["flag_id"], str) and uuid.match(row["flag_id"])):
            return "flag_id"
        if not whole(row.get("transcript_turn_index"), 0, 100_000):
            return "transcript_turn_index"
        if row.get("spoken_at") is not None and not (isinstance(row["spoken_at"], str) and iso.match(row["spoken_at"])):
            return "spoken_at"
        if row.get("played_ms") is not None and not whole(row["played_ms"], 0, 3_600_000):
            return "played_ms"
        if "interrupted" in row and not isinstance(row["interrupted"], bool):
            return "interrupted"
        if speaker == "bot":
            if row.get("kind") not in ROUTE_BOT_KINDS:
                return "kind"
            text = row.get("text")
            if not isinstance(text, str) or not 1 <= len(text) <= 2000 or "\x00" in text:
                return "text"
            if row.get("source") not in ROUTE_SOURCES:
                return "source"
        elif row.get("kind") != "candidate_held":
            return "kind"
    return None


class TestSeamUtteranceBody(unittest.TestCase):
    """(b) The rows the voice builds, against the route's strict validator."""

    def test_every_kind_the_voice_maps_to_is_a_kind_the_route_knows(self) -> None:
        self.assertTrue(set(UTTERANCE_KIND.values()) <= set(ROUTE_BOT_KINDS))

    def test_the_mirror_refuses_what_the_route_refuses(self) -> None:
        good = {"session_id": "00000000-0000-4000-8000-000000000001", "rows": [{
            "episode_id": "1-1", "flag_id": None, "transcript_turn_index": 4, "spoken_at": "2026-12-17T10:00:00.123Z",
            "interrupted": False, "speaker": "bot", "kind": "face_first", "text": "Hi.", "source": "fixed",
        }]}
        self.assertIsNone(route_body_problem(good))
        bad_cases = {
            "unknown key": lambda b: b["rows"][0].update(extra=1),
            "candidate text": lambda b: b["rows"][0].update(speaker="candidate", kind="candidate_held"),
            "episode": lambda b: b["rows"][0].update(episode_id="-x"),
            "kind": lambda b: b["rows"][0].update(kind="settle"),
            "played": lambda b: b["rows"][0].update(played_ms=3_600_001),
            "rows": lambda b: b.update(rows=[]),
        }
        for name, change in bad_cases.items():
            with self.subTest(name=name):
                body = json.loads(json.dumps(good))
                change(body)
                self.assertIsNotNone(route_body_problem(body))


class _Collect:
    def __init__(self) -> None:
        self.lines: list[tuple[str, str, dict]] = []

    def info(self, event: str, **meta: Any) -> None:
        self.lines.append(("info", event, meta))

    def warn(self, event: str, **meta: Any) -> None:
        self.lines.append(("warn", event, meta))

    error = warn


def bare_mixin(poster: Any, delays: tuple[float, ...] = POST_RETRY_DELAYS) -> Any:
    host = r1_face_episode.FaceEpisodeMixin.__new__(r1_face_episode.FaceEpisodeMixin)
    host._face_poster = poster
    host._face_retry_delays = delays
    host._face_log = _Collect()
    return host


class TestSeamRetries(unittest.IsolatedAsyncioTestCase):
    def test_retry_rule_table(self) -> None:
        table = [
            ((503, "status"), True), ((None, "network"), True), ((None, "timeout"), True),
            ((200, "ok"), False), ((400, "status"), False), ((404, "status"), False),
            ((409, "status"), False), ((413, "status"), False), ((401, "status"), False),
            ((500, "status"), False), ((None, "bad_url"), False), ((None, "no_secret"), False),
        ]
        for (status, word), expected in table:
            self.assertEqual(retry_post(status, word), expected, (status, word))
        self.assertEqual(POST_RETRY_DELAYS, (0.5, 1.5, 4.0))

    async def test_503_and_network_are_tried_four_times_with_the_stated_backoff(self) -> None:
        for answer in ((503, "status"), (None, "network"), (None, "timeout")):
            with self.subTest(answer=answer):
                tries: list[int] = []
                waits: list[float] = []
                real_sleep = asyncio.sleep

                async def poster(_body: Any) -> tuple[int | None, str]:
                    tries.append(len(waits))
                    return answer

                async def sleep(delay: float, *args: Any, **kwargs: Any) -> None:
                    waits.append(delay)
                    await real_sleep(0)

                # The waits the code asks for, in order between the tries (not measured gaps:
                # the Windows loop clock moves in ~15.6 ms steps, so a 10 ms gap can read 0).
                host = bare_mixin(poster, delays=(0.01, 0.03, 0.06))
                with mock.patch.object(r1_face_episode.asyncio, "sleep", sleep):
                    await host._face_deliver({"rows": []})
                self.assertEqual(tries, [0, 1, 2, 3])
                self.assertEqual(waits, [0.01, 0.03, 0.06])
                self.assertIn("r1_face_utterance_post_failed",
                              [meta.get("error_type") for _lvl, _e, meta in host._face_log.lines])

    async def test_client_errors_are_never_retried(self) -> None:
        for status in (400, 404, 409, 413, 500):
            with self.subTest(status=status):
                tries: list[int] = []

                async def poster(_body: Any) -> tuple[int | None, str]:
                    tries.append(status)
                    return status, "status"

                await bare_mixin(poster)._face_deliver({"rows": []})
                self.assertEqual(tries, [status])

    async def test_a_poster_that_raises_is_a_network_failure_and_never_escapes(self) -> None:
        calls = []

        async def poster(_body: Any) -> tuple[int | None, str]:
            calls.append(1)
            raise RuntimeError("boom")

        await bare_mixin(poster, delays=(0.0, 0.0, 0.0))._face_deliver({"rows": []})
        self.assertEqual(len(calls), 4)

    async def test_success_after_a_503_stops_trying(self) -> None:
        answers = [(503, "status"), (200, "ok"), (200, "ok")]
        used = []

        async def poster(_body: Any) -> tuple[int | None, str]:
            used.append(1)
            return answers[len(used) - 1]

        await bare_mixin(poster, delays=(0.0, 0.0, 0.0))._face_deliver({"rows": []})
        self.assertEqual(len(used), 2)


class TestSeamSessionFactsCount(unittest.TestCase):
    """(c) The count key the voice writes versus the key the API's assessment reads
    (``r1IntegrityUtteranceCount``: ``payload.integrity_utterances`` of the latest session_facts)."""

    def test_the_count_reaches_the_payload_top_level_under_the_api_s_key(self) -> None:
        event = session_facts_event(None, {}, roleplay_seconds=10.0, extra={"integrity_utterances": 7})
        self.assertEqual(event["event_type"], "session_facts")
        self.assertEqual(event["payload"]["integrity_utterances"], 7)

    def test_without_the_count_the_payload_has_no_such_key(self) -> None:
        event = session_facts_event(None, {}, roleplay_seconds=10.0, extra={})
        self.assertNotIn("integrity_utterances", event["payload"])


# =============================================================================== the switches


class TestSwitches(unittest.TestCase):
    def test_face_switch_values(self) -> None:
        table = {
            None: ("off", False), "": ("off", False), "off": ("off", False), " OFF ": ("off", False),
            "log": ("log", False), " Log ": ("log", False), "on": ("on", False), "ON": ("on", False),
            "say": ("off", True), "true": ("off", True), "1": ("off", True),
            # Ruling 2026-12-17: ``staff`` (the API's word) is a synonym of ``on`` on the voice too.
            "staff": ("on", False), " Staff ": ("on", False),
        }
        for raw, expected in table.items():
            env = {} if raw is None else {"R1_LEXY_FACE_EVERY_TIME": raw}
            self.assertEqual(face_switch(env), expected, raw)

    def test_face_end_seconds_default_and_bounds(self) -> None:
        # Review of #649, M4 (ruling 2026-12-18): no face_off outcome is accepted end to end, so the
        # timed ending is not available yet: every value reads as 0, and any set value is reported.
        table = {None: 0.0, "": 0.0, "0": 0.0, "-5": 0.0, "abc": 0.0, "2.5": 0.0, "3601": 0.0,
                 "1": 0.0, " 300 ": 0.0, "3600": 0.0}
        for raw, expected in table.items():
            env = {} if raw is None else {"R1_LEXY_FACE_END_SECONDS": raw}
            self.assertEqual(face_end_seconds(env), expected, raw)
            self.assertEqual(r1_face_episode.face_end_requested(env), raw not in (None, "", "0"), raw)

    def test_protected_markers(self) -> None:
        protected = ["L-EXIT", "L-EXIT-WRAP", "L-SIL-END", "L-CLOSE", "L-CLOSE-2", "L-SYSTEM-STOP",
                     "L-TIME-UP", "L-LEARNER-BYE", "L-LEARNER-HANGUP", "L-MEDIA-PAUSE-CAM",
                     "L-INT-SECOND", FACE_MARKER + "FIRST", FACE_MARKER + "ACK"]
        free = ["L-ICE-Q1", "L-TRANSITION", "llm", "L-ASIDE-END", FACE_AGAIN_MARKER, "", None]
        for marker in protected:
            self.assertTrue(is_protected(marker), marker)
        for marker in free:
            self.assertFalse(is_protected(marker), marker)


# =============================================================================== the line pool


class FakeTime:
    def __init__(self) -> None:
        self.now = 0.0

    def clock(self) -> float:
        return self.now

    async def sleep(self, seconds: float) -> None:
        self.now += max(0.0, seconds)
        await asyncio.sleep(0)


VERBS = ("move", "come", "shift", "slide", "step", "lean", "scoot", "hop", "get", "pop", "nudge",
         "edge", "drift", "glide", "wander", "head", "inch", "ease")


def good_lines() -> dict[str, list[str]]:
    return {
        "first": [f"Could you {verb} back into the camera's frame, please?" for verb in VERBS[:4]],
        "repeat": [f"Whenever you can, please {verb} back into the frame." for verb in VERBS[4:16]],
        "past": [f"Your face left the frame for a moment just {when}. Please keep in view."
                 for when in ("now", "then", "there")],
        "ack": ["Thank you, lovely.", "Thanks, that works well.", "Thank you so much.", "Thanks a lot."],
        "stalled": ["Your video has paused. Could you check your camera?",
                    "Your camera feed stopped. Could you check it's running?"],
    }


class TestFixedLines(unittest.TestCase):
    def test_every_fixed_line_passes_its_own_checks_and_step_1_s_camera_rules(self) -> None:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            guard = dict(step1_sight(object()).guard_fields)
        self.assertIn("sight", guard)
        for kind, lines in FIXED_LINES.items():
            self.assertGreaterEqual(len(lines), 2, kind)
            self.assertEqual(len({r1_face_lines.normalize(t) for t in lines}), len(lines), kind)
            for text in lines:
                for name in ("", "Asha"):
                    self.assertIsNone(line_problem(kind, text, first_name=name, guard_fields=guard), (kind, text))

    def test_no_fixed_or_session_line_names_cheating_identity_or_says_she_sees(self) -> None:
        words = re.compile(r"\b(cheat\w*|identity|someone|somebody|anyone|person|people|else|"
                           r"verify|really you|i can see|i see|see you|watching)\b", re.I)
        lines = [t for texts in FIXED_LINES.values() for t in texts]
        lines += [r1_face_episode.SETTLE_LINE, r1_face_episode.CARRY_ON_LINE]
        for text in lines:
            self.assertIsNone(words.search(text), text)

    def test_the_utterance_text_limit_is_the_route_s_stored_length(self) -> None:
        self.assertEqual(TEXT_LIMIT, 400)


class TestLineChecks(unittest.TestCase):
    def test_lines_that_break_a_check_are_refused(self) -> None:
        table = [
            ("first", "Why did you leave the frame? Please come back.", "accusation"),
            ("first", "Please stop hiding from the camera.", "accusation"),
            ("repeat", "Are you cheating? Could you come back into frame?", "accusation"),
            ("repeat", "I can't see you. Could you come back into frame?", "sight_claim"),
            ("repeat", "I can see your desk. Could you come back into frame?", "sight_claim"),
            ("first", "You look tired. Could you come back into frame?", "sight_claim"),
            ("first", "Nice shirt! Could you come back into frame?", "appearance"),
            ("first", "Could you come back into frame in 5 seconds?", "markup"),
            ("first", "The camera frame is empty right now.", "no_request"),
            ("ack", "Thanks. Could you stay there?", "asks"),
            ("ack", "Thank you, is that better?", "asks"),
            ("repeat", "Could you please " + "really " * 14 + "come back?", "too_long"),
        ]
        for kind, text, reason in table:
            with self.subTest(text=text):
                self.assertEqual(line_problem(kind, text), reason)

    def test_duplicates_are_refused_after_normalising(self) -> None:
        seen = {r1_face_lines.normalize("Could you come back into frame, please?")}
        self.assertEqual(line_problem("first", "could you come back into FRAME please", seen=seen), "duplicate")


def run_pool(runner: Any, time: FakeTime) -> FaceLinePool:
    return FaceLinePool(runner=runner, clock=time.clock, sleep=time.sleep, activation_wait=5,
                        activation_poll=1, log=lambda *a, **k: None)


class TestPool(unittest.IsolatedAsyncioTestCase):
    async def test_generated_lines_failing_a_check_are_dropped_and_good_ones_kept(self) -> None:
        lines = good_lines()
        bad = {
            "first": ["Why did you leave? Please come back.", "I can't see you, could you come back?"],
            "repeat": ["You keep leaving. Please come back into frame.", "Please come back into frame."],
            "ack": ["Thanks, can you stay there?"],
        }
        payload = {kind: bad.get(kind, []) + texts for kind, texts in lines.items()}
        payload["repeat"].insert(2, "Please come back into frame.")  # a duplicate of a kept one
        calls = []

        async def runner(messages: Any) -> tuple[str, int]:
            calls.append(messages)
            return "```json\n" + json.dumps(payload) + "\n```", 10

        time = FakeTime()
        pool = run_pool(runner, time)
        await pool.run(lambda: True)
        self.assertEqual(pool.status, "ready")
        self.assertEqual(len(calls), 1)
        kept = {kind: [e.text for e in entries] for kind, entries in pool._lines.items()}
        for kind, texts in kept.items():
            self.assertLessEqual(len(texts), KIND_COUNTS[kind])
            for text in texts:
                self.assertIsNone(line_problem(kind, text, seen=()), text)
            self.assertNotIn("Why did you leave? Please come back.", texts)
        self.assertEqual(kept["repeat"].count("Please come back into frame."), 1)
        # the only personal input is the first name, and only through the system prompt
        blob = json.dumps(calls[0])
        self.assertNotIn("Asha", blob)

    async def test_the_picker_never_repeats_in_an_episode_and_falls_back_to_fixed_then_none(self) -> None:
        lines = good_lines()

        async def runner(messages: Any) -> tuple[str, int]:
            if '"repeat": 6' in messages[-1]["content"] or "1 new lines" in messages[-1]["content"]:
                raise RuntimeError("no more lines")
            return json.dumps(lines), 10

        time = FakeTime()
        pool = run_pool(runner, time)
        await pool.run(lambda: True)
        got = []
        for _ in range(12 + len(FIXED_LINES["repeat"]) + 2):
            line = await pool.next("repeat", "7-1")
            got.append(line)
        texts = [line.text for line in got if line is not None]
        self.assertEqual(len(texts), len({r1_face_lines.normalize(t) for t in texts}))
        sources = [line.source for line in got if line is not None]
        self.assertEqual(sources[:12], ["generated"] * 12)
        self.assertEqual(set(sources[12:]), {"fixed"})
        self.assertIsNone(got[-1])  # never a repeat within the episode: None, not a duplicate
        # a new episode starts again from unused/least-used lines
        fresh = await pool.next("repeat", "7-2")
        self.assertEqual(fresh.source, "generated")

    async def test_pool_off_builds_nothing(self) -> None:
        session = mock.Mock()
        with mock.patch.dict(os.environ, {"R1_LEXY_FACE_POOL": "off", "R1_LEXY_SIGHT": "on"}):
            self.assertIsNone(r1_face_lines.start_face_pool(session))
        self.assertEqual(session.mock_calls, [])
        self.assertIsNone(r1_face_lines.face_pool_of(object()))


# =============================================================================== phone isolation


PHONE_ENTRY = ["agent.py", "r1_routing.py", *sorted(p.name for p in HERE.glob("phone*.py"))]
FACE_MODULES = {"r1_face_episode", "r1_face_presence", "r1_face_lines", "r1_lexy_sight"}


def module_level_imports(path: Path) -> set[str]:
    """Names imported at module level (not inside a function or method)."""
    tree = ast.parse(path.read_text(encoding="utf-8"))
    found: set[str] = set()

    def visit(node: ast.AST, in_function: bool) -> None:
        for child in ast.iter_child_nodes(node):
            inside = in_function or isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.Lambda))
            if not inside:
                if isinstance(child, ast.Import):
                    found.update(alias.name.split(".")[0] for alias in child.names)
                elif isinstance(child, ast.ImportFrom) and child.module and child.level == 0:
                    found.add(child.module.split(".")[0])
            visit(child, inside)

    visit(tree, False)
    return found


class TestPhoneIsolation(unittest.TestCase):
    def test_nothing_the_phone_flow_loads_at_import_reaches_the_face_modules(self) -> None:
        local = {p.stem for p in HERE.glob("*.py")}
        seen: set[str] = set()
        todo = [name[:-3] for name in PHONE_ENTRY]
        while todo:
            name = todo.pop()
            if name in seen or name not in local:
                continue
            seen.add(name)
            todo.extend(module_level_imports(HERE / f"{name}.py") & local)
        self.assertTrue({"agent", "r1_routing", "phone"} <= seen)
        self.assertEqual(seen & FACE_MODULES, set())
        self.assertNotIn("r1_session", seen)  # agent.py reaches R1 only lazily

    def test_the_face_modules_import_no_phone_module(self) -> None:
        for name in FACE_MODULES - {"r1_lexy_sight"}:
            imports = module_level_imports(HERE / f"{name}.py")
            self.assertFalse({i for i in imports if i.startswith("phone") or i == "agent"}, name)
            self.assertNotIn("r1_session", imports, name)


# The tests the tester left out of 4379bb2f (they exposed D4), added unchanged.
class TestLeftOutLineChecks(unittest.TestCase):
    def test_lines_naming_another_person_identity_or_cheating_are_refused(self) -> None:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            guard = dict(step1_sight(object()).guard_fields)
        table = [
            ("repeat", "Is someone else there with you? Could you move back into frame?"),
            ("repeat", "Could you ask the other person to step aside and come back into frame?"),
            ("repeat", "Please confirm your identity by moving back into frame."),
            ("first", "Please come back into frame so we can verify it is really you."),
            ("first", "Could you come back into frame? Nobody else should be helping you."),
            ("repeat", "Please come back into frame, no notes or phones."),
            ("first", "Please return to the camera; looking away is not okay."),
        ]
        for kind, text in table:
            with self.subTest(text=text):
                self.assertIsNotNone(line_problem(kind, text, first_name="Asha", guard_fields=guard))

    def test_an_acknowledgement_never_claims_she_can_see_the_candidate(self) -> None:
        with mock.patch.dict(os.environ, {"R1_LEXY_SIGHT": "on"}):
            guard = dict(step1_sight(object()).guard_fields)
        for text in ("Great to see you again.", "Good to see you back, thanks."):
            with self.subTest(text=text):
                self.assertIsNotNone(line_problem("ack", text, guard_fields=guard))


if __name__ == "__main__":
    unittest.main()
