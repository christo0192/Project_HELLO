"""Independent session tests of "she sees", voice half: the real ``R1Interview`` with the scene on.

Written from the build brief (``sees-voice.md``), the seams (``sees-order.md`` S3 to S7) and the
owner's binding rules (``pr12-notes.md``), not from the builder's tests.  The interview runs over
the fakes of ``test_r1_core`` through ``test_r1_meet_media.MediaSim``; the look, keep and row
posts go to fakes injected into the scene runtime; the second-person line comes from a fake runner.
No SDK, no model, no network.  The manual clock drives ages; the look wait is real loop time and is
shortened only where a test waits it out on purpose.
"""
from __future__ import annotations

import asyncio
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_lexy_scene as scene  # noqa: E402
from r1_lexy_compliment import (  # noqa: E402
    CAMERA_RULES, SECOND_PERSON_FIXED, SECOND_PERSON_REPLIES,
)
from r1_lexy_sight import SIGHT_TOPIC  # noqa: E402
from r1_phases import R1Phase  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    FakeChatMessage,
    FakeSpeechHandle,
    capture_r1_logs,
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
)
from tests.test_r1_meet_media import MediaSim  # noqa: E402

SWITCHES = ("R1_LEXY_SIGHT", "R1_LEXY_SCENE", "R1_LEXY_COMPLIMENTS")
# CHANGED (fix D5): the closed words that rode on ``method`` were dropped by the logger (it keeps
# ``method`` for HTTP verbs only); they now ride on ``rejection_reason`` (a reason, or the failed
# step's error type) and ``phase`` (a kind or a source), both on the logger's allowlist and checked
# against its safe-identifier pattern.
LOG_KEYS = {"timestamp", "level", "component", "event", "correlationId", "error_type",
            "error_category", "schema", "method", "option_count", "duration_sec", "turn_index",
            "http_status", "rejection_reason", "phase"}


def note(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "faces": "1", "main_face_visible": "yes", "glasses": "yes", "facial_hair": "none",
        "top_colour": "blue", "top_type": "collared_shirt", "background_kind": "plain_wall",
        "lighting": "good", "other_people": "no", "smiling": "yes", "hair": "short",
        "overall_look": "smart_casual", "confidence": "high", "objects": [],
        "accessories": ["watch"],
    }
    base.update(changes)
    return base


def presence(seq: int, face: str = "present", faces: int | None = None) -> bytes:
    return json.dumps({
        "v": 1, "kind": "presence", "epoch": 1, "seq": seq, "face": face,
        "faces": (1 if face == "present" else 0) if faces is None else faces,
        "video": "on", "why": "ok", "absent_ms": 0,
    }).encode()


def scene_packet(seq: int, *, epoch: int = 1, the_note: Any = "default", compliments: Any = True,
                 **extra: Any) -> bytes:
    body: dict[str, Any] = {
        "v": 1, "kind": "scene", "epoch": epoch, "seq": seq, "note_id": f"{epoch}-{seq}",
        "reason": "periodic", "age_ms": 0, "machine": "m1",
    }
    if the_note is not None:
        body["note"] = note() if the_note == "default" else the_note
    if compliments is not None:
        body["compliments"] = compliments
    body.update(extra)
    return json.dumps(body).encode()


def scene_logs(logs: list[dict[str, Any]]) -> list[dict[str, Any]]:
    return [line for line in logs if line.get("error_type") == "r1_lexy_scene"]


def scene_used(reply: Any) -> str:
    """CHANGED (review B1, round 3; F3, M2): the prompt carries no camera facts, options or
    second-person note any more; what the code-built reply uses is read from ``reply.scene``
    in the old block's words, so the note-choice tests keep their meaning.  The prompt itself
    must hold none of it (checked here)."""
    from r1_lexy_scene import facts_line

    info = getattr(reply, "scene", None)
    prompt = str(getattr(reply, "note", None) or "")
    for block in ("camera check note", "[second person check:", "[compliment option:"):
        assert block not in prompt, prompt
    if info is None:
        return ""
    if getattr(info, "second", None) is not None:
        return "\n[second person check: code-built]"
    if not info.scene_turn:
        return ""
    packet = SimpleNamespace(note_id=info.note_id, note=info.note) if info.note else None
    return "\n" + facts_line(packet)


class SceneSession(MediaSim):
    """A Meet interview with the three switches set as given (None = unset)."""

    async def boot_scene(self, sight: str | None = "on", scene_value: str | None = "on",
                         compliments: str | None = "on", **kwargs: Any) -> SimpleNamespace:
        patcher = mock.patch.dict(os.environ, {})
        patcher.start()
        self.addCleanup(patcher.stop)
        for name, value in zip(SWITCHES, (sight, scene_value, compliments)):
            os.environ.pop(name, None)
            if value is not None:
                os.environ[name] = value
        sim = await self.boot("on", mic="on", cam="on", **kwargs)
        sim.rows, sim.looks, sim.keeps, sim.markers = [], [], [], []
        sim.look_answer = (200, {"asked": True})
        sim.on_look = None
        sim.post_answer = (200, "ok")
        rt = sim.interview._scene
        if rt is not None:
            async def poster(body: dict[str, Any]) -> tuple[int, str]:
                sim.rows.append(json.loads(json.dumps(body)))
                return sim.post_answer

            async def looker(path: str, body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
                (sim.looks if path == scene.LOOK_PATH else sim.keeps).append((path, dict(body)))
                if path == scene.LOOK_PATH and sim.on_look is not None:
                    return await sim.on_look(body)
                return sim.look_answer

            rt.poster = poster
            rt.looker = looker
            rt.retry_delays = (0.0, 0.0, 0.0)
        original = sim.interview._start_text

        def spy(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            sim.markers.append((marker, sim.interview.machine.phase, text))
            return original(text, interruptible=interruptible, marker=marker, voice=voice)

        sim.interview._start_text = spy  # type: ignore[method-assign]
        return sim

    def send(self, sim: SimpleNamespace, data: Any, *, topic: str = scene.SCENE_TOPIC,
             participant: Any = None) -> None:
        sim.ctx.room.emit("data_received",
                          SimpleNamespace(topic=topic, participant=participant, data=data))

    def seen(self, sim: SimpleNamespace, seq: int = 1, face: str = "present",
             faces: int | None = None) -> None:
        self.send(sim, presence(seq, face, faces), topic=SIGHT_TOPIC)

    async def reply(self, sim: SimpleNamespace, text: str, *, said: str | None = None,
                    interrupted: bool = False) -> str:
        """One generated reply through the real guard, then its bot row; returns what was said."""
        handle = FakeSpeechHandle("reply")
        sim.session.emit("speech_created", SimpleNamespace(
            speech_handle=handle, source="generate_reply", user_initiated=False))

        async def provider(_messages: Any) -> Any:
            yield text

        chunks = [c async for c in sim.interview.llm_node_stream(SimpleNamespace(items=[]),
                                                                    provider)]
        out = "".join(str(chunk) for chunk in chunks).strip()
        spoken = out if said is None else said
        sim.session.current_speech = handle
        sim.session.emit("agent_state_changed",
                         SimpleNamespace(old_state="listening", new_state="speaking"))
        sim.session.emit("conversation_item_added", SimpleNamespace(
            item=FakeChatMessage(spoken, interrupted=interrupted)))
        sim.session.current_speech = None
        sim.session.emit("agent_state_changed",
                         SimpleNamespace(old_state="speaking", new_state="listening"))
        handle.finish()
        await self.settle()
        await self.posted(sim)
        return out

    async def posted(self, sim: SimpleNamespace) -> None:
        rt = sim.interview._scene
        for _ in range(50):
            if rt is None or not [t for t in rt.posts if not t.done()]:
                break
            await asyncio.sleep(0)
        await self.settle()

    def bot_rows(self, sim: SimpleNamespace) -> list[dict[str, Any]]:
        return [row for body in sim.rows for row in body["rows"] if row["speaker"] == "bot"]

    def held_rows(self, sim: SimpleNamespace) -> list[dict[str, Any]]:
        return [row for body in sim.rows for row in body["rows"]
                if row["kind"] == "candidate_held"]

    def note_of(self, sim: SimpleNamespace) -> str:
        reply = sim.interview._last_reply  # CHANGED (review B1, round 3): + scene_used
        return str(reply.note or "") + scene_used(reply)

    async def ready(self, sim: SimpleNamespace, *, faces: int = 1, the_note: Any = "default",
                    compliments: Any = True) -> None:
        """Icebreaker, the face present, two agreeing notes 5 s apart (the newest fresh)."""
        await self.in_icebreaker(sim)
        self.seen(sim, 1, faces=faces)
        self.send(sim, scene_packet(1, the_note=the_note, compliments=compliments))
        sim.clock.advance(5)
        self.send(sim, scene_packet(2, the_note=the_note, compliments=compliments))


# ======================================================================================= off


class TestOffIsTheBase(SceneSession):
    """Off, unset, garbage, a missing sight switch, a phone-style round, or no packet at all:
    the interview speaks, notes and logs exactly as without the scene."""

    async def script(self, sight: str | None, value: str | None, *, packets: bool,
                     meet: bool = True) -> dict[str, Any]:
        with capture_r1_logs() as logs:
            sim = await self.boot_scene(sight, value, "on", meet=meet)
            await self.in_icebreaker(sim)
            self.seen(sim, 1)
            if packets:
                self.send(sim, scene_packet(1))
                self.send(sim, scene_packet(2, second_person="1-1"))
            await self.speak(sim, "Can you see me?")
            first_note = self.note_of(sim)
            said = await self.reply(sim, "Yes, I can see you. Nice glasses, by the way.")
            await self.speak(sim, "I work in insurance sales right now.")
            second_note = self.note_of(sim)
            said_two = await self.reply(sim, "Lovely. You look sharp today. What do you sell?")
            await self.tick(sim, 3)
        events = [(line.get("event"), line.get("error_type"), line.get("error_category"))
                  for line in logs]
        return {"scene": sim.interview._scene, "said": [said, said_two],
                "notes": [first_note, second_note], "transcript": list(sim.transcript),
                # The marker spy goes in after boot, so whether it sees the opening line is a
                # race (a slow first run misses it): the opening's own markers are left out.
                "markers": [m[0] for m in sim.markers if not m[0].startswith("L-OPEN")],
                "events": events,
                "scene_logs": scene_logs(logs), "rows": sim.rows, "looks": sim.looks,
                "facts": sim.interview._face_facts()}

    async def test_every_off_value_matches_unset(self) -> None:
        base = await self.script("on", None, packets=True)
        self.assertIsNone(base["scene"])
        for value in ("off", "OFF", "1", "true", "yes", "garbage\u00e9", "o n", "on;", ""):
            with self.subTest(value=value):
                got = await self.script("on", value, packets=True)
                self.assertIsNone(got["scene"])
                for key in ("said", "notes", "transcript", "markers", "events", "facts"):
                    self.assertEqual(got[key], base[key], key)
                self.assertEqual(got["scene_logs"], [])

    async def test_the_scene_needs_sight_and_a_meet_round(self) -> None:
        for sight, meet in ((None, True), ("off", True), ("on", False)):
            with self.subTest(sight=sight, meet=meet):
                got = await self.script(sight, "on", packets=True, meet=meet)
                self.assertIsNone(got["scene"])
                self.assertEqual(got["scene_logs"], [])

    async def test_on_without_any_packet_is_the_base(self) -> None:
        base = await self.script("on", None, packets=False)
        got = await self.script("on", "on", packets=False)
        self.assertIsNotNone(got["scene"])
        for key in ("said", "notes", "transcript", "markers", "events", "facts"):
            self.assertEqual(got[key], base[key], key)
        self.assertEqual((got["rows"], got["looks"], got["scene_logs"]), ([], [], []))
        self.assertNotIn("camera check note", got["notes"][0])

    async def test_the_scene_switches_are_read_once_at_the_start(self) -> None:
        sim = await self.boot_scene("on", "on", "on")
        rt = sim.interview._scene
        os.environ["R1_LEXY_SCENE"] = "off"
        os.environ["R1_LEXY_COMPLIMENTS"] = "off"
        self.assertIs(sim.interview._scene, rt)
        self.assertTrue(rt.compliments.enabled)


# ======================================================================================= packets


class TestPacketsInTheSession(SceneSession):
    async def test_a_participant_can_never_send_a_scene_packet(self) -> None:
        sim = await self.boot_scene()
        with capture_r1_logs() as logs:
            for who in (SimpleNamespace(identity="candidate"), SimpleNamespace(identity=""),
                        object()):
                self.send(sim, scene_packet(1), participant=who)
        rt = sim.interview._scene
        self.assertFalse(rt.receiver.active)
        self.assertEqual(rt.receiver.rejected, 3)
        lines = scene_logs(logs)
        self.assertEqual([(x["error_category"], x.get("schema")) for x in lines],
                         [("rejected", "sender")] * 3)

    async def test_bad_packets_never_raise_and_log_closed_words_only(self) -> None:
        sim = await self.boot_scene()
        weird = [None, b"", b"\xff", "x", 5, {"v": 1}, b"[]" * 600,
                 scene_packet(1, the_note=note(colour="blue")),
                 scene_packet(1, the_note=note(glasses="maybe")),
                 scene_packet(1, age_ms=-5), scene_packet(1, pad="y" * 2100)]
        with capture_r1_logs() as logs:
            for data in weird:
                self.send(sim, data)
            sim.ctx.room.emit("data_received",
                              SimpleNamespace(topic=scene.SCENE_TOPIC, participant=None))
        self.assertFalse(sim.interview._scene.receiver.active)
        lines = scene_logs(logs)
        self.assertEqual(len(lines), len(weird) + 1)
        for line in lines:
            self.assertLessEqual(set(line), LOG_KEYS, line)
            self.assertIn(line.get("schema"), ("payload", "size", "note"))
        dumped = json.dumps(logs)
        self.assertNotIn("blue", dumped)
        self.assertNotIn("maybe", dumped)
        await self.in_icebreaker(sim)
        self.assertFalse(sim.task.done())

    async def test_another_topic_never_reaches_the_scene(self) -> None:
        sim = await self.boot_scene()
        for topic in ("r1Scene", "r1scene ", "r1presence", "", None):
            self.send(sim, scene_packet(1), topic=topic)
        self.assertFalse(sim.interview._scene.receiver.active)

    async def test_note_values_never_reach_a_log_line(self) -> None:
        sim = await self.boot_scene()
        with capture_r1_logs() as logs:
            await self.ready(sim, the_note=note(top_colour="purple", hair="medium",
                                                accessories=["bracelet"]))
            await self.speak(sim, "What am I wearing?")
            await self.reply(sim, "You're wearing a purple shirt.")
            await self.speak(sim, "Thanks, I sell cars.")
            await self.reply(sim, "Cars, nice. And your medium hair suits you.")
            sim.interview._scene_close()
        dumped = json.dumps(logs)
        for word in ("purple", "medium", "bracelet", "1-2", "collared"):
            self.assertNotIn(word, dumped)
        for line in scene_logs(logs):
            self.assertLessEqual(set(line), LOG_KEYS, line)


# ======================================================================================= answers


class TestSceneAnswers(SceneSession):
    async def test_a_fresh_note_answers_without_a_look_and_only_on_that_turn(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.speak(sim, "Can you see me?")
        first = self.note_of(sim)
        self.assertIn("[camera check note: note=1-2: glasses=yes", first)
        self.assertNotIn(CAMERA_RULES, first)  # CHANGED (review B1, round 3; F3): no rules
        self.assertEqual(sim.looks, [])
        said = await self.reply(sim, "Yeah, I can see you. You have a beautiful specs on.")
        # CHANGED (review B1, round 2): the answer is built by code; none of the model's words are
        # said
        self.assertNotIn("beautiful", said)
        self.assertTrue(said.startswith(("Yes, I can see you", "Yeah, I can see you")), said)
        await self.speak(sim, "Great, so I sell insurance.")
        self.assertNotIn("camera check note", self.note_of(sim))
        rows = self.bot_rows(sim)
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["kind"], rows[0]["note_id"], rows[0]["subject"]),
                         ("scene_answer", "1-2", "smile"))  # CHANGED (review B1, round 2)
        self.assertEqual(rows[0]["source"], "fixed")  # CHANGED (review B1, round 2)
        self.assertEqual(rows[0]["text"], said)
        held = self.held_rows(sim)
        self.assertEqual(len(held), 1)
        self.assertEqual(held[0]["episode_id"], rows[0]["episode_id"])
        self.assertEqual(held[0]["transcript_turn_index"] + 1,
                         rows[0]["transcript_turn_index"])
        self.assertEqual(sim.keeps, [(scene.KEEP_PATH, {
            "session_id": sim.rows[0]["session_id"], "epoch": 1, "machine": "m1",
            "note_id": "1-2"})])

    async def test_a_wrong_value_on_the_scene_turn_never_reaches_the_candidate(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.speak(sim, "What am I wearing?")
        said = await self.reply(sim, "You're wearing a red shirt.")
        self.assertNotIn("red", said.lower())
        self.assertTrue(said)
        self.assertEqual(self.bot_rows(sim)[0]["text"], said)

    async def test_a_low_or_failed_note_is_no_note(self) -> None:
        for newest in (note(confidence="low"), None):
            with self.subTest(newest=newest):
                sim = await self.boot_scene()
                await self.in_icebreaker(sim)
                self.seen(sim, 1)
                if newest is None:
                    self.send(sim, scene_packet(1))
                    self.send(sim, scene_packet(2, the_note=None, failed="timeout"))
                else:
                    self.send(sim, scene_packet(1, the_note=newest))
                await self.speak(sim, "Can you see me?")
                self.assertIn(f"[camera check note: {scene.NOTE_NONE}]", self.note_of(sim))
                await self.reply(sim, "Yes, I can see you.")
                row = self.bot_rows(sim)[0]
                self.assertEqual(row["kind"], "scene_answer")
                self.assertNotIn("note_id", row)
                self.assertEqual(sim.keeps, [])

    async def test_a_note_from_before_the_face_left_is_not_used(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        self.seen(sim, 2, face="absent")
        self.seen(sim, 3, face="present")
        sim.interview._scene.look_wait_s = 0.05
        await self.speak(sim, "Can you see me?")
        self.assertIn(f"[camera check note: {scene.NOTE_NONE}]", self.note_of(sim))

    async def test_a_long_scene_question_is_not_held(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.speak(sim, "Can you see me okay?")
        self.assertEqual(len(self.held_rows(sim)), 1)
        await self.reply(sim, "Yes, I can see you.")
        long = "Just one quick thing before we go on, can you actually see me right now?"
        self.assertEqual(len(long.split()), 15)
        await self.speak(sim, long)
        self.assertIn("[camera check note:", self.note_of(sim))
        self.assertEqual(len(self.held_rows(sim)), 1)

    async def test_the_mock_call_never_looks_now(self) -> None:
        sim = await self.boot_scene()
        await self.in_icebreaker(sim)
        self.seen(sim, 1)
        self.send(sim, scene_packet(1))
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview,
                                                       session=sim.session))
        await self.played_out(sim)
        self.seen(sim, 2)
        await self.speak(sim, "Sorry, can you see me?")
        await self.tick(sim, 2)
        self.assertEqual(sim.looks, [])


# ======================================================================================= look now


class TestLookNow(SceneSession):
    async def stale(self, sim: SimpleNamespace) -> None:
        await self.ready(sim)
        sim.clock.advance(5)  # the newest note is 5 s old: too old for an answer
        self.seen(sim, 2)

    async def test_the_defaults(self) -> None:
        sim = await self.boot_scene()
        self.assertEqual(scene.LOOK_WAIT_SECONDS, 2.5)
        self.assertEqual(sim.interview._scene.look_wait_s, 2.5)
        self.assertEqual(scene.ANSWER_FRESH_MS, 3000)

    async def test_an_echo_ends_the_wait_and_its_note_answers(self) -> None:
        sim = await self.boot_scene()
        await self.stale(sim)

        async def on_look(body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
            self.send(sim, scene_packet(3, the_note=note(top_colour="green"),
                                        look_id=body["look_id"], reason="look"))
            return 200, {"asked": True}

        sim.on_look = on_look
        emitted: list[tuple[Any, ...]] = []
        original = sim.interview._emit_latency

        def spy(name: str, *args: Any, **kwargs: Any) -> Any:
            emitted.append((name, args, kwargs))
            return original(name, *args, **kwargs)

        loop = asyncio.get_running_loop()
        with mock.patch.object(sim.interview, "_emit_latency", spy), capture_r1_logs() as logs:
            began = loop.time()
            await self.speak(sim, "What colour is my shirt?")
            took = loop.time() - began
        self.assertLess(took, 2.0)
        self.assertEqual(len(sim.looks), 1)
        body = sim.looks[0][1]
        self.assertEqual(set(body), {"session_id", "epoch", "machine", "look_id", "reason"})
        self.assertEqual((body["epoch"], body["machine"], body["reason"]), (1, "m1", "question"))
        self.assertRegex(body["look_id"], r"^[a-z0-9]{1,16}$")
        self.assertIn("note=1-3", self.note_of(sim))
        self.assertIn("top_colour=green", self.note_of(sim))
        waits = [e for e in emitted if e[0] == "look_wait_ms"]
        self.assertEqual(len(waits), 1)
        self.assertEqual(waits[0][2].get("category"), "answered")
        outcomes = [x.get("schema") for x in scene_logs(logs) if x["error_category"] == "look"]
        self.assertEqual(outcomes, ["asked", "answered"])

    async def test_a_hanging_look_post_never_holds_the_turn_past_the_wait(self) -> None:
        sim = await self.boot_scene()
        await self.stale(sim)
        never = asyncio.Event()

        async def on_look(_body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
            await never.wait()
            return 200, {"asked": True}

        sim.on_look = on_look
        sim.interview._scene.look_wait_s = 0.3
        loop = asyncio.get_running_loop()
        with capture_r1_logs() as logs:
            began = loop.time()
            await self.speak(sim, "Can you see me?")
            took = loop.time() - began
        self.assertGreaterEqual(took, 0.25)
        self.assertLess(took, 1.5)
        self.assertIn(f"[camera check note: {scene.NOTE_NONE}]", self.note_of(sim))
        outcomes = [x.get("schema") for x in scene_logs(logs) if x["error_category"] == "look"]
        self.assertEqual(outcomes, ["asked", "timeout"])
        self.assertFalse(sim.task.done())
        never.set()

    async def test_a_refused_or_garbage_look_answer_ends_the_wait_at_once(self) -> None:
        for answer in ((503, {}), (200, {"asked": False}), (200, {}), (None, {"asked": True})):
            with self.subTest(answer=answer):
                sim = await self.boot_scene()
                await self.stale(sim)
                sim.look_answer = answer
                loop = asyncio.get_running_loop()
                with capture_r1_logs() as logs:
                    began = loop.time()
                    await self.speak(sim, "Can you see me?")
                    took = loop.time() - began
                self.assertLess(took, 1.5)
                outcomes = [x.get("schema") for x in scene_logs(logs)
                            if x["error_category"] == "look"]
                self.assertEqual(outcomes, ["asked", "refused"])

    async def test_a_raising_look_post_is_contained_and_the_turn_goes_on(self) -> None:
        sim = await self.boot_scene()
        await self.stale(sim)

        async def on_look(_body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
            raise ValueError("boom")

        sim.on_look = on_look
        sim.interview._scene.look_wait_s = 0.2
        await self.speak(sim, "Can you see me?")
        self.assertIn("camera check", self.note_of(sim))
        self.assertFalse(sim.task.done())
        self.assertEqual(sim.early_ends, [])

    async def test_a_stop_in_the_wait_holds_the_turn(self) -> None:
        sim = await self.boot_scene()
        await self.stale(sim)
        interview = sim.interview

        async def on_look(_body: dict[str, Any]) -> tuple[int, dict[str, Any]]:
            interview._stop_requested = "candidate_left"
            return 200, {"asked": True}

        sim.on_look = on_look
        interview._scene.look_wait_s = 0.2
        before = interview._last_reply
        with mock.patch.object(type(interview), "_stop_outcome",
                               lambda self: getattr(self, "_stop_requested", None)):
            turn = SimpleNamespace(text_content="Can you see me?", id="msg_stop")
            with self.assertRaises(Exception) as caught:
                await sim.session.agent.on_user_turn_completed(None, turn)
        self.assertEqual(type(caught.exception).__name__, "StopResponse")
        self.assertIs(interview._last_reply, before)


# ===================================================================================== compliments


class TestCompliments(SceneSession):
    async def offer_turn(self, sim: SimpleNamespace, text: str = "I sell insurance.") -> str:
        # CHANGED (review B1): the offer's code-built line is picked at random; the first choice
        # (the glasses) keeps these tests deterministic
        with mock.patch("r1_lexy_scene.secrets.choice", lambda seq: seq[0]):
            await self.speak(sim, text)
        return self.note_of(sim)

    @staticmethod
    def offer_of(sim: SimpleNamespace) -> Any:
        """CHANGED (review B1): the latest reply's scene info (the offer is no longer in the
        prompt)."""
        return getattr(getattr(sim.interview, "_latest_reply", None), "scene", None)

    async def test_an_icebreaker_turn_gets_an_offer_from_two_agreeing_notes(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        text = await self.offer_turn(sim)
        # CHANGED (review B1): no option block in the prompt; the reply carries the offer
        self.assertNotIn("[compliment option:", text)
        info = self.offer_of(sim)
        self.assertTrue(info.unprompted)
        self.assertIn("smile", info.offered)
        self.assertEqual(info.lead, "Nice glasses, by the way.")
        self.assertNotIn("camera check note", text)

    async def test_no_offer_without_every_gate(self) -> None:
        cases = {
            "switch": dict(compliments_env=None),
            "packet_flag": dict(flag=False),
            "packet_flag_string": dict(flag="true"),
            "two_faces": dict(faces=2),
            "other_people": dict(the_note=note(other_people="unsure")),
            "low": dict(the_note=note(confidence="low")),
        }
        for name, case in cases.items():
            with self.subTest(case=name):
                sim = await self.boot_scene(compliments=case.get("compliments_env", "on"))
                await self.ready(sim, faces=case.get("faces", 1),
                                 the_note=case.get("the_note", "default"),
                                 compliments=case.get("flag", True))
                self.assertNotIn("compliment option", await self.offer_turn(sim))

    async def test_a_kept_compliment_is_the_only_unprompted_one(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.offer_turn(sim)
        # CHANGED (review B1): the model's own compliment goes; the code-built one is placed
        said = await self.reply(sim, "Insurance, nice. Love the glasses, by the way. "
                                     "What kind of insurance?")
        self.assertEqual(said, "Insurance, nice. Nice glasses, by the way. "
                               "What kind of insurance?")
        rows = self.bot_rows(sim)
        self.assertEqual([(r["kind"], r["episode_id"], r["subject"], r["note_id"])
                          for r in rows], [("compliment", "cp-1", "glasses", "1-2")])
        given = sim.interview._scene.compliments.given
        self.assertEqual([(g["subject"], g["unprompted"]) for g in given], [("glasses", True)])
        text = await self.offer_turn(sim, "Mostly health insurance for families.")
        self.assertNotIn("compliment option", text)
        said = await self.reply(sim, "Families, great. And that blue shirt is sharp. Why "
                                     "health?")
        self.assertNotIn("shirt", said)
        self.assertEqual(len(self.bot_rows(sim)), 1)

    async def test_an_offer_is_used_only_when_said_and_three_at_most(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        rt = sim.interview._scene
        # CHANGED (review B1): the line is code's, so an offer goes unused only when its line is
        # not said (cut off before the subject word); three offers at most
        for n in range(3):
            await self.offer_turn(sim, f"Answer {n} here.")
            self.assertTrue(self.offer_of(sim).unprompted)
            await self.reply(sim, "Okay. Tell me more?", said="Okay.", interrupted=True)
        self.assertEqual(rt.compliments.offers, 3)
        self.assertEqual(rt.compliments.given, [])
        await self.offer_turn(sim, "Answer four.")
        self.assertFalse(getattr(self.offer_of(sim), "unprompted", False))

    async def test_no_offer_in_the_mock_call(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview,
                                                       session=sim.session))
        await self.played_out(sim)
        self.send(sim, scene_packet(3))
        self.assertEqual(sim.interview._scene_block(), "phase")
        self.assertIsNone(getattr(sim.interview._last_reply, "scene", None))

    async def test_the_kill_switch_on_the_newest_packet_takes_the_compliment_live(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.offer_turn(sim)
        self.send(sim, scene_packet(3, compliments=False))
        said = await self.reply(sim, "Insurance, nice. Love the glasses, by the way. Why?")
        self.assertNotIn("glasses", said)
        self.assertEqual(self.bot_rows(sim), [])

    async def test_an_opening_look_is_asked_while_the_candidate_talks(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        rt = sim.interview._scene
        rt.compliment_again_s = 0.05
        sim.clock.advance(7)  # the newest note is over 6 s old
        sim.session.emit("user_state_changed",
                         SimpleNamespace(old_state="listening", new_state="speaking"))
        await self.settle()
        await asyncio.sleep(0.12)
        await self.settle()
        reasons = [(body["reason"]) for _path, body in sim.looks]
        self.assertEqual(reasons, ["compliment", "compliment"])
        for _ in range(10):
            sim.session.emit("user_state_changed",
                             SimpleNamespace(old_state="speaking", new_state="listening"))
            sim.session.emit("user_state_changed",
                             SimpleNamespace(old_state="listening", new_state="speaking"))
            await asyncio.sleep(0.07)
        self.assertLessEqual(len(sim.looks), scene.COMPLIMENT_LOOKS_MAX)
        self.assertEqual(scene.COMPLIMENT_LOOKS_MAX, 6)


# ======================================================================================= the ask


class TestTheSecondPersonAsk(SceneSession):
    async def crowd(self, sim: SimpleNamespace, appearance: str = "1-1", seq: int = 3) -> None:
        self.seen(sim, seq + 10, faces=2)
        self.send(sim, scene_packet(seq, the_note=note(faces="2", other_people="yes"),
                                    second_person=appearance))

    def runner(self, sim: SimpleNamespace, line: str | None, *, hang: bool = False) -> list[Any]:
        calls: list[Any] = []

        async def run(messages: list[dict[str, str]]) -> str:
            calls.append(messages)
            if hang:
                await asyncio.Event().wait()
            if line is None:
                raise RuntimeError("model down")
            return line

        sim.interview._scene_runner = run
        return calls

    def asks(self, sim: SimpleNamespace) -> list[str]:
        return [text for marker, _phase, text in sim.markers if marker == scene.ASK_MARKER]

    # CHANGED (review pass 4): the ask is fixed text, the model is not asked, the row says fixed
    async def test_the_fixed_question_is_said_once_with_its_row(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        calls = self.runner(sim, "Oh, is someone there with you right now?")
        await self.crowd(sim)
        await self.tick(sim, 1)
        self.assertEqual(self.asks(sim), [SECOND_PERSON_FIXED[0]])
        self.assertEqual(len(calls), 0)
        rows = [r for r in self.bot_rows(sim) if r["kind"] == "second_person_ask"]
        self.assertEqual(len(rows), 1)
        self.assertEqual((rows[0]["source"], rows[0]["episode_id"], rows[0]["note_id"]),
                         ("fixed", "sp-1-1", "1-3"))
        self.send(sim, scene_packet(4, the_note=note(faces="2", other_people="yes"),
                                    second_person="1-1"))
        await self.tick(sim, 1)
        self.assertEqual(len(self.asks(sim)), 1)

    async def test_a_failed_late_or_accusing_line_becomes_the_fixed_one(self) -> None:
        for name, line, hang in (("raises", None, False), ("hangs", "Is anyone with you?", True),
                                 ("accuses", "Is someone feeding you answers?", False),
                                 ("voice", "Is that someone's voice I hear?", False)):
            with self.subTest(case=name):
                sim = await self.boot_scene()
                await self.ready(sim)
                self.runner(sim, line, hang=hang)
                sim.interview._scene.ask_deadline_s = 0.1
                await self.crowd(sim)
                await self.tick(sim, 1)
                await asyncio.sleep(0.15)
                await self.tick(sim, 1)
                self.assertEqual(self.asks(sim), [SECOND_PERSON_FIXED[0]])
                row = [r for r in self.bot_rows(sim) if r["kind"] == "second_person_ask"][0]
                self.assertEqual(row["source"], "fixed")

    async def test_the_deadline_default_is_2_5_s(self) -> None:
        sim = await self.boot_scene()
        self.assertEqual(sim.interview._scene.ask_deadline_s, 2.5)

    async def test_one_face_by_the_time_it_is_due_drops_it(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        self.runner(sim, "Is anyone there with you?")
        self.send(sim, scene_packet(3, the_note=note(faces="2", other_people="yes"),
                                    second_person="1-1"))
        await self.tick(sim, 10)
        self.assertEqual(self.asks(sim), [])
        self.assertIsNone(sim.interview._scene.ask)

    async def test_three_asks_at_most_and_one_per_appearance(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        self.runner(sim, "Is anyone there with you?")
        for n, appearance in enumerate(("1-1", "1-1", "2-1", "3-1", "4-1", "5-1")):
            await self.crowd(sim, appearance, seq=3 + n)
            await self.tick(sim, 1)
            await self.speak(sim, "No, it's just me.")
            await self.tick(sim, 31)
        self.assertEqual(len(self.asks(sim)), 3)
        self.assertEqual(scene.ASKS_MAX, 3)

    async def test_an_m044_line_holds_the_ask_for_60_s(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        self.runner(sim, "Is anyone there with you?")
        sim.interview._scene_integrity_line("faces_multiple")
        await self.crowd(sim)
        await self.tick(sim, 5)
        self.assertEqual(self.asks(sim), [])

    async def test_the_mock_call_defers_and_one_face_after_it_drops(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        self.runner(sim, "Is anyone there with you?")
        await self.advance_to_roleplay(SimpleNamespace(clock=sim.clock, interview=sim.interview,
                                                       session=sim.session))
        await self.played_out(sim)
        await self.crowd(sim)
        await self.tick(sim, 5)
        self.assertEqual(self.asks(sim), [])
        rt = sim.interview._scene
        self.assertTrue(rt.ask is not None and rt.ask.deferred)
        self.assertFalse(any(phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE)
                             for marker, phase, _t in sim.markers if marker == scene.ASK_MARKER))

    async def test_the_window_turn_is_held_when_short_and_answered_with_the_note(self) -> None:
        for words, held in ((12, True), (13, False)):
            with self.subTest(words=words):
                sim = await self.boot_scene()
                await self.ready(sim)
                self.runner(sim, "Is anyone there with you?")
                await self.crowd(sim)
                await self.tick(sim, 1)
                text = " ".join(["no"] * (words - 1) + ["thanks."])
                await self.speak(sim, text)
                rows = [r for r in self.held_rows(sim) if r["episode_id"] == "sp-1-1"]
                self.assertEqual(len(rows), 1 if held else 0)
                self.assertIn("[second person check:", self.note_of(sim))
                said = await self.reply(sim, "Thanks for letting me know. Is someone feeding "
                                             "you answers? Let's go on.")
                self.assertNotIn("feeding", said)
                # CHANGED (review B1, round 3; M2): the whole reply is one fixed line
                self.assertIn(said, SECOND_PERSON_REPLIES)


# ======================================================================================= rows


class TestRowsAndCounts(SceneSession):
    async def answer_once(self, sim: SimpleNamespace) -> None:
        await self.ready(sim)
        await self.speak(sim, "Can you see me?")
        await self.reply(sim, "Yes, I can see you.")

    async def test_the_count_follows_inserted(self) -> None:
        for word, expected in (("ok", 2), ("partial", 1)):
            with self.subTest(word=word):
                sim = await self.boot_scene()
                sim.post_answer = (200, word)
                await self.answer_once(sim)
                self.assertEqual(sim.interview._face_facts(),
                                 {"integrity_utterances": expected})

    async def test_a_200_is_never_posted_again_and_a_400_never_retried(self) -> None:
        for status, posts in ((200, 2), (400, 2), (409, 2), (503, 2 * 4)):
            with self.subTest(status=status):
                sim = await self.boot_scene()
                sim.post_answer = (status, "ok" if status == 200 else "status")
                await self.answer_once(sim)
                await self.posted(sim)
                self.assertEqual(len(sim.rows), posts)

    async def test_no_key_is_posted_twice(self) -> None:
        sim = await self.boot_scene()
        await self.answer_once(sim)
        keys = [(r["speaker"], r["transcript_turn_index"]) for b in sim.rows for r in b["rows"]]
        self.assertEqual(len(keys), len(set(keys)))
        sim.interview._scene_record(dict(sim.rows[-1]["rows"][0]))
        await self.posted(sim)
        self.assertEqual(len(sim.rows), 2)

    async def test_a_hanging_poster_never_blocks_the_turns_or_the_close(self) -> None:
        sim = await self.boot_scene()
        never = asyncio.Event()

        async def poster(body: dict[str, Any]) -> tuple[int, str]:
            sim.rows.append(body)
            await never.wait()
            return 200, "ok"

        sim.interview._scene.poster = poster
        await self.answer_once(sim)
        await self.speak(sim, "Thanks. I sell insurance.")
        self.assertIsNotNone(sim.interview._last_reply)
        sim.interview._scene_close()
        self.assertTrue([t for t in sim.interview._scene.posts if not t.done()])
        never.set()

    async def test_post_bodies_carry_only_the_seam_fields(self) -> None:
        sim = await self.boot_scene()
        await self.answer_once(sim)
        allowed = {"episode_id", "flag_id", "transcript_turn_index", "spoken_at", "speaker",
                   "kind", "text", "interrupted", "source", "note_id", "subject", "played_ms"}
        for body in sim.rows:
            self.assertEqual(set(body), {"session_id", "rows"})
            for row in body["rows"]:
                self.assertLessEqual(set(row), allowed)
                self.assertNotIn("note", row)
        for _path, body in sim.keeps:
            self.assertEqual(set(body), {"session_id", "epoch", "machine", "note_id"})


# ===================================================================================== containment


class TestContainment(SceneSession):
    async def test_three_failures_turn_the_scene_off_with_one_line_each(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        interview = sim.interview
        with mock.patch.object(scene.SceneReceiver, "accept",
                               side_effect=KeyError("secret-value")), \
                capture_r1_logs() as logs:
            for seq in range(3, 7):
                self.send(sim, scene_packet(seq))
        self.assertIsNone(interview._scene)
        failed = [x for x in scene_logs(logs) if x["error_category"] == "failed"]
        self.assertEqual(len(failed), 3)
        self.assertEqual({x["schema"] for x in failed}, {"packet"})
        self.assertEqual([x["option_count"] for x in failed], [1, 2, 3])
        self.assertNotIn("secret-value", json.dumps(logs))
        self.assertEqual([x for x in scene_logs(logs) if x["error_category"] == "off"][0]
                         ["level"], "warn")
        await self.speak(sim, "Can you see me?")
        self.assertNotIn("camera check note", self.note_of(sim))
        self.assertFalse(sim.task.done())
        self.assertEqual(sim.early_ends, [])

    async def test_a_failing_reply_note_hook_keeps_the_reply(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        with mock.patch.object(type(sim.interview), "_scene_facts",
                               side_effect=RuntimeError("x")):
            await self.speak(sim, "Can you see me?")
        self.assertIn("[camera check:", self.note_of(sim))
        said = await self.reply(sim, "Yes, I can see you.")
        self.assertEqual(said, "Yes, I can see you.")
        self.assertEqual(sim.early_ends, [])


if __name__ == "__main__":
    unittest.main()
