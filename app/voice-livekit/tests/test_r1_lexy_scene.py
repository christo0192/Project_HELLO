"""Lexy sees (``r1_lexy_scene``, ``R1_LEXY_SCENE``): scene notes on ``r1scene``, the look-now wait,
the scene facts, compliments, the second-person ask and the vision utterance rows.

Pure parts (the switch, the strict parser, the receiver's order and age arithmetic) and whole
sessions run by the real driver over the ``test_r1_core`` fakes (``MediaSim``, a manual clock).
Every look, keep and row post goes to a fake: no network, no model.
"""
from __future__ import annotations

import asyncio
import dataclasses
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

import r1_session  # noqa: E402
from r1_guard import StreamGuard  # noqa: E402
from r1_lexy_compliment import (  # noqa: E402
    CAMERA_RULES,
    SECOND_PERSON_FIXED,
    SECOND_PERSON_NOTE,
)
from r1_lexy_scene import (  # noqa: E402
    ASK_FRESH_SECONDS,
    ENUMS,
    KEEP_PATH,
    LISTS,
    LOOK_PATH,
    NOTE_NONE,
    SCENE_MAX_PACKET_BYTES,
    SCENE_TOPIC,
    SUBJECTS,
    SceneReceiver,
    _ReplyScene,
    compliments_enabled,
    facts_line,
    parse_scene_packet,
    scene_enabled,
    validate_note,
)
from r1_phases import R1Phase  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    capture_r1_logs,
    error_types,
    final_event,
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
)
from tests.test_r1_lexy_sight import packet as presence_packet  # noqa: E402
from tests.test_r1_meet_media import MediaSim  # noqa: E402

FIXTURE = HERE.parent / "r1-watch" / "tests" / "fixtures" / "scene_enums.json"


def note(**over: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "faces": "1", "main_face_visible": "yes", "glasses": "yes", "facial_hair": "beard",
        "top_colour": "blue", "top_type": "collared_shirt", "background_kind": "shelves",
        "lighting": "good", "other_people": "no", "smiling": "yes", "hair": "short",
        "overall_look": "smart_casual", "confidence": "high", "objects": ["plant"],
        "accessories": ["watch"],
    }
    base.update(over)
    return base


def scene_body(seq: int = 1, *, epoch: int = 1, age_ms: int = 0, reason: str = "periodic",
               machine: str = "m1", note_value: Any = "default", **extra: Any) -> dict[str, Any]:
    body: dict[str, Any] = {
        "v": 1, "kind": "scene", "epoch": epoch, "seq": seq, "note_id": f"{epoch}-{seq}",
        "reason": reason, "age_ms": age_ms, "machine": machine,
    }
    if "failed" not in extra:
        body["note"] = note() if note_value == "default" else note_value
    body.update(extra)
    return body


def raw(body: dict[str, Any]) -> bytes:
    return json.dumps(body).encode()


# ------------------------------------------------------------------------------------- pure


class TestSwitches(unittest.TestCase):
    def test_only_on_is_on(self) -> None:
        for value in ("on", " ON ", "On"):
            self.assertTrue(scene_enabled({"R1_LEXY_SCENE": value}), value)
            self.assertTrue(compliments_enabled({"R1_LEXY_COMPLIMENTS": value}), value)
        for value in ("", "off", "1", "true", "yes", "staff", "o n", "\x00"):
            self.assertFalse(scene_enabled({"R1_LEXY_SCENE": value}), value)
            self.assertFalse(compliments_enabled({"R1_LEXY_COMPLIMENTS": value}), value)
        self.assertFalse(scene_enabled({}))


class TestParser(unittest.TestCase):
    def ok(self, body: dict[str, Any]) -> Any:
        packet, why = parse_scene_packet(raw(body))
        self.assertEqual(why, "ok", body)
        return packet

    def bad(self, body: Any) -> str:
        packet, why = parse_scene_packet(body if isinstance(body, bytes) else raw(body))
        self.assertIsNone(packet)
        return why

    def test_a_valid_note_and_a_failed_packet(self) -> None:
        packet = self.ok(scene_body(compliments=True, look_id="ab12"))
        self.assertEqual(packet.note, note())
        self.assertTrue(packet.compliments)
        self.assertEqual(packet.look_id, "ab12")
        failed = self.ok(scene_body(2, failed="timeout"))
        self.assertIsNone(failed.note)
        self.assertEqual(failed.failed, "timeout")

    def test_an_unknown_top_level_key_is_accepted(self) -> None:
        self.ok(scene_body(future_field={"x": 1}))

    def test_the_note_is_strict(self) -> None:
        cases = [
            note(extra="x"),
            {k: v for k, v in note().items() if k != "hair"},
            note(glasses=True),
            note(top_colour="teal"),
            note(objects=["plant", "lamp"]),  # unsorted
            note(objects=["lamp", "lamp"]),
            note(accessories=[]),
            note(accessories=["none", "watch"]),
            note(accessories=["unsure", "watch"]),
            note(faces=1),
            "a note",
        ]
        for value in cases:
            self.assertEqual(self.bad(scene_body(note_value=value)), "note", value)
            self.assertIsNone(validate_note(value))

    def test_the_envelope_is_strict(self) -> None:
        both = scene_body(failed="timeout")
        both["note"] = note()
        cases = [
            both,
            {k: v for k, v in scene_body().items() if k != "note"},
            scene_body(failed="crashed"),
            scene_body(v=2), scene_body(v=True), scene_body(kind="presence"),
            scene_body(epoch=True), scene_body(seq=-1), scene_body(age_ms=60_001),
            scene_body(note_id="1_1"), scene_body(reason="bored"), scene_body(machine="M-1"),
            scene_body(look_id="UPPER"), scene_body(second_person=True),
            scene_body(2, failed="timeout", second_person="1-1"),
        ]
        for body in cases:
            self.assertNotEqual(self.bad(body), "ok", body)
        self.assertEqual(self.bad(b"not json"), "payload")
        self.ok(scene_body(second_person="12-3"))

    def test_the_size_cap(self) -> None:
        body = scene_body(padding="x" * SCENE_MAX_PACKET_BYTES)
        self.assertEqual(self.bad(body), "size")

    def test_the_fixture_matches_the_embedded_values(self) -> None:
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual({k: list(v) for k, v in ENUMS.items()}, fixture["enums"])
        self.assertEqual({k: list(v) for k, v in LISTS.items()}, fixture["lists"])
        self.assertEqual(list(SUBJECTS), fixture["subjects"])


class Clock:
    def __init__(self) -> None:
        self.value = 100.0

    def __call__(self) -> float:
        return self.value


class TestReceiver(unittest.TestCase):
    def test_order_and_epochs(self) -> None:
        r = SceneReceiver(Clock())
        self.assertEqual(r.accept(raw(scene_body(2)))[0], "first")
        self.assertEqual(r.accept(raw(scene_body(2)))[0], "order")
        self.assertEqual(r.accept(raw(scene_body(1)))[0], "order")
        self.assertEqual(r.accept(raw(scene_body(3)))[0], "ok")
        self.assertIsNotNone(r.previous_note)
        self.assertEqual(r.accept(raw(scene_body(1, epoch=2)))[0], "ok")
        self.assertIsNone(r.previous_note)  # a new epoch carries nothing over
        self.assertEqual(r.accept(raw(scene_body(9, epoch=1)))[0], "order")

    def test_age_includes_the_relay_and_the_time_since_receipt(self) -> None:
        clock = Clock()
        r = SceneReceiver(clock)
        _, packet = r.accept(raw(scene_body(age_ms=1000)))
        self.assertEqual(r.age_ms(packet), 1300)
        clock.value += 1.0
        self.assertEqual(r.age_ms(packet), 2300)
        clock.value += 0.7
        self.assertEqual(r.usable(3000), (packet, 3000))
        clock.value += 0.002
        self.assertIsNone(r.usable(3000))

    def test_an_older_note_is_never_used(self) -> None:
        r = SceneReceiver(Clock())
        r.accept(raw(scene_body(1)))
        self.assertIsNotNone(r.usable(3000))
        r.accept(raw(scene_body(2, failed="no_face")))
        self.assertIsNone(r.usable(3000))

    def test_a_person_change_makes_an_earlier_frame_unusable(self) -> None:
        clock = Clock()
        r = SceneReceiver(clock)
        r.accept(raw(scene_body(1)))
        self.assertIsNone(r.usable(3000, after=clock.value))
        self.assertIsNotNone(r.usable(3000, after=clock.value - 1))

    def test_facts_line(self) -> None:
        r = SceneReceiver(Clock())
        _, packet = r.accept(raw(scene_body(1)))
        line = facts_line(packet)
        self.assertTrue(line.startswith("[camera check note: note=1-1: glasses=yes"))
        self.assertIn("top_colour=blue", line)
        self.assertIn("background=shelves", line)
        self.assertIn("accessories=watch", line)
        self.assertTrue(line.endswith("; others_in_view=no]"))
        self.assertIn(NOTE_NONE, facts_line(None))
        _, low = r.accept(raw(scene_body(2, note_value=note(confidence="low"))))
        self.assertIn(NOTE_NONE, facts_line(low))


# ------------------------------------------------------------------------------------- sessions


class SceneSim(MediaSim):
    async def boot_scene(self, scene: str | None = "on", *, compliments: str | None = None,
                         sight: str | None = "on", **kwargs: Any) -> SimpleNamespace:
        env = {"R1_LEXY_SIGHT": sight, "R1_LEXY_SCENE": scene, "R1_LEXY_COMPLIMENTS": compliments}
        patcher = mock.patch.dict(os.environ, {k: v for k, v in env.items() if v is not None})
        patcher.start()
        self.addCleanup(patcher.stop)
        for key, value in env.items():
            if value is None:
                os.environ.pop(key, None)
        os.environ.pop("R1_LEXY_FACE_EVERY_TIME", None)
        sim = await self.boot("off", **kwargs)
        sim.looks, sim.posts, sim.seq, sim.pseq = [], [], 0, 0
        sim.on_look = None
        sim.markers = []
        start = sim.interview._start_text

        def spy(text: str, *, interruptible: bool, marker: str, voice: str) -> Any:
            sim.markers.append(marker)
            return start(text, interruptible=interruptible, marker=marker, voice=voice)

        sim.interview._start_text = spy  # type: ignore[method-assign]
        rt = sim.interview._scene
        if rt is not None:
            async def looker(path: str, body: Any) -> tuple[int, dict[str, Any]]:
                sim.looks.append((path, dict(body)))
                if sim.on_look is not None:
                    return await sim.on_look(path, body)
                return 200, {"asked": True}

            async def poster(body: Any) -> tuple[int, str]:
                sim.posts.append(body)
                return 200, "ok"

            rt.looker = looker
            rt.poster = poster
            rt.retry_delays = (0.0, 0.0, 0.0)
        return sim

    def presence(self, sim: SimpleNamespace, face: str = "present", faces: int | None = None
                 ) -> None:
        sim.pseq += 1
        data = presence_packet(face, seq=sim.pseq, faces=faces)
        sim.ctx.room.emit("data_received",
                          SimpleNamespace(topic="r1presence", participant=None, data=data))

    def scene(self, sim: SimpleNamespace, *, participant: Any = None, **kw: Any) -> None:
        sim.seq += 1
        data = raw(scene_body(sim.seq, **kw))
        sim.ctx.room.emit("data_received",
                          SimpleNamespace(topic=SCENE_TOPIC, participant=participant, data=data))

    async def note_for(self, sim: SimpleNamespace, text: str) -> str:
        await self.speak(sim, text)
        reply = sim.interview._latest_reply  # CHANGED (review B1, round 3): + scene_used
        return (reply.note or "") + scene_used(reply)

    def rows(self, sim: SimpleNamespace) -> list[dict[str, Any]]:
        return [row for body in sim.posts for row in body["rows"]]

    async def ready(self, sim: SimpleNamespace, **kw: Any) -> None:
        await self.in_icebreaker(sim)
        self.presence(sim)
        self.scene(sim, **kw)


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


class TestInert(SceneSim):
    async def test_off_is_identical_and_builds_nothing(self) -> None:
        off = await self.boot_scene(None)
        self.assertIsNone(off.interview._scene)
        await self.in_icebreaker(off)
        self.presence(off)
        with capture_r1_logs() as logs:
            self.scene(off)
        plain = await self.note_for(off, "Hey, can you see me?")
        self.assertNotIn("r1_lexy_scene", error_types(logs))
        self.assertNotIn("camera check note", plain)

        sim = await self.boot_scene("on")
        await self.in_icebreaker(sim)
        self.presence(sim)
        self.assertEqual(await self.note_for(sim, "Hey, can you see me?"), plain)  # no packet
        self.assertEqual(sim.looks, [])  # no packet, no look
        ctx = sim.interview._interviewer_guard_context(sim.interview._latest_reply)
        self.assertIsNone(ctx.scene)

    async def test_needs_sight_and_a_meet_round(self) -> None:
        self.assertIsNone((await self.boot_scene("on", sight=None)).interview._scene)
        self.assertIsNone((await self.boot_scene("on", meet=False)).interview._scene)
        self.assertIsNone((await self.boot_scene("garbage")).interview._scene)

    async def test_a_packet_from_a_participant_is_refused(self) -> None:
        sim = await self.boot_scene("on")
        with capture_r1_logs() as logs:
            self.scene(sim, participant=SimpleNamespace(identity="meet-3f2a9c1e"))
        self.assertFalse(sim.interview._scene.receiver.active)
        lines = [x for x in logs if x.get("error_type") == "r1_lexy_scene"]
        self.assertEqual([(x.get("error_category"), x.get("schema")) for x in lines],
                         [("rejected", "sender")])

    async def test_the_count_is_written_with_the_face_switch_off(self) -> None:
        sim = await self.boot_scene("on")
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})


class TestFactsAndLooks(SceneSim):
    async def test_a_fresh_note_answers_without_a_look_and_only_this_turn(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        with capture_r1_logs() as logs:
            text = await self.note_for(sim, "Hey, can you see me?")
        self.assertIn("[camera check note: note=1-1: glasses=yes", text)
        self.assertNotIn(CAMERA_RULES, text)  # CHANGED (review B1, round 3; F3): no rules
        self.assertEqual(sim.looks, [])
        self.assertIn("r1_lexy_scene", error_types(logs))
        later = await self.note_for(sim, "I work in retail sales at the moment.")
        self.assertNotIn("camera check note", later)

    async def test_a_stale_note_asks_for_a_look_answered_by_an_echo(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        sim.clock.advance(5)

        async def answer(path: str, body: Any) -> tuple[int, dict[str, Any]]:
            self.assertEqual(path, LOOK_PATH)
            self.assertEqual(set(body), {"session_id", "epoch", "machine", "look_id", "reason"})
            self.assertEqual(body["reason"], "question")
            self.scene(sim, look_id=body["look_id"], reason="look",
                       note_value=note(top_colour="green"))
            return 200, {"asked": True}

        sim.on_look = answer
        with capture_r1_logs() as logs:
            text = await self.note_for(sim, "What am I wearing?")
        self.assertIn("note=1-2:", text)
        self.assertIn("top_colour=green", text)
        looks = [(x.get("error_category"), x.get("schema")) for x in logs
                 if x.get("error_type") == "r1_lexy_scene"]
        self.assertIn(("look", "answered"), looks)
        waits = [x for x in logs if x.get("error_type") == "r1_latency"
                 and x.get("schema") == "look_wait_ms"]
        self.assertEqual(len(waits), 1)

    async def test_a_newer_note_without_the_echo_also_ends_the_wait(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        sim.clock.advance(5)

        async def answer(path: str, body: Any) -> tuple[int, dict[str, Any]]:
            sim.clock.advance(1.0)  # the frame is taken after the post
            self.scene(sim, reason="periodic")
            return 200, {"asked": True}

        sim.on_look = answer
        text = await self.note_for(sim, "What am I wearing?")
        self.assertIn("note=1-2:", text)

    async def test_a_timeout_gives_note_none_and_never_the_old_note(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        sim.interview._scene.look_wait_s = 0.05
        sim.clock.advance(5)
        with capture_r1_logs() as logs:
            text = await self.note_for(sim, "What am I wearing?")
        self.assertIn(NOTE_NONE, text)
        self.assertNotIn("note=1-1", text)
        self.assertEqual(len(sim.looks), 1)
        looks = [(x.get("error_category"), x.get("schema")) for x in logs
                 if x.get("error_type") == "r1_lexy_scene"]
        self.assertIn(("look", "timeout"), looks)

    async def test_a_refused_look_ends_the_wait_at_once(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        sim.interview._scene.look_wait_s = 30.0  # the test would hang if the refusal waited

        async def refuse(path: str, body: Any) -> tuple[int, dict[str, Any]]:
            return 200, {"asked": False, "why": "capped"}

        sim.on_look = refuse
        sim.clock.advance(5)
        text = await asyncio.wait_for(self.note_for(sim, "What am I wearing?"), 10)
        self.assertIn(NOTE_NONE, text)

    async def test_a_media_hold_or_a_stop_in_the_wait_ends_the_turn(self) -> None:
        for patch in ("_media_turn_held", "_stop_outcome"):
            with self.subTest(patch=patch):
                sim = await self.boot_scene("on")
                await self.ready(sim)
                sim.clock.advance(5)
                interview = sim.interview
                held = {"on": False}
                value = (lambda turn: held["on"]) if patch == "_media_turn_held" else (
                    lambda: "candidate_left" if held["on"] else None)
                original = getattr(interview, patch)

                def hold(*args: Any) -> Any:
                    return value(*args) if held["on"] else original(*args)

                async def answer(path: str, body: Any) -> tuple[int, dict[str, Any]]:
                    held["on"] = True
                    self.scene(sim, look_id=body["look_id"], reason="look")
                    return 200, {"asked": True}

                sim.on_look = answer
                before = interview._latest_reply
                text = "What am I wearing?"
                sim.session.emit("user_input_transcribed", final_event(text))
                await self.settle()
                with mock.patch.object(interview, patch, side_effect=hold):
                    with self.assertRaises(r1_session.StopResponse):
                        await sim.session.agent.on_user_turn_completed(
                            None, SimpleNamespace(text_content=text, id="msg_scene_hold"))
                self.assertIs(interview._latest_reply, before)

    async def test_an_integrity_hold_counts_too(self) -> None:
        sim = await self.boot_scene("on")
        interview = sim.interview
        with mock.patch.object(interview, "_integrity", object()), \
                mock.patch.object(interview, "_integrity_turn_held", return_value=True):
            self.assertTrue(interview._scene_turn_held(SimpleNamespace(row=None)))
        self.assertFalse(interview._scene_turn_held(SimpleNamespace(row=None)))


class TestCompliments(SceneSim):
    async def offered(self, sim: SimpleNamespace) -> str:
        await self.ready(sim, compliments=True)
        self.scene(sim, compliments=True)  # a second agreeing note: the unmeasured subjects too
        # CHANGED (review B1): the offer's line is built by code and picked at random; the first
        # choice (the glasses) keeps these tests deterministic
        with mock.patch("r1_lexy_scene.secrets.choice", lambda seq: seq[0]):
            return await self.note_for(sim, "I work in retail sales at the moment.")

    async def test_an_opening_turn_gets_one_offer_when_the_packet_allows(self) -> None:
        # CHANGED (review B1): the model is never invited (no option block in the prompt); the
        # reply carries one code-built compliment from the note's offered subjects
        from r1_lexy_compliment import compliment_lines, sight_pure

        sim = await self.boot_scene("on", compliments="on")
        text = await self.offered(sim)
        self.assertNotIn("[compliment option:", text)
        info = sim.interview._latest_reply.scene
        self.assertTrue(info.unprompted)
        self.assertIn("glasses", info.offered)
        self.assertIn("smile", info.offered)
        self.assertEqual((info.lead, info.lead_subject), ("Nice glasses, by the way.", "glasses"))
        self.assertIn(info.lead, compliment_lines("glasses", info.note))
        self.assertTrue(sight_pure(info.lead, info.note))

    async def test_no_offer_without_the_packet_flag_or_the_switch(self) -> None:
        sim = await self.boot_scene("on", compliments="on")
        await self.ready(sim)
        self.assertNotIn("[compliment option:",
                         await self.note_for(sim, "I work in retail sales at the moment."))
        off = await self.boot_scene("on")
        self.assertNotIn("[compliment option:", await self.offered(off))

    async def test_the_live_gates(self) -> None:
        sim = await self.boot_scene("on", compliments="on")
        await self.ready(sim, compliments=True)
        interview, rt = sim.interview, sim.interview._scene
        self.assertIsNone(interview._scene_block(rt))
        for phase in (R1Phase.ROLEPLAY, R1Phase.ASIDE, R1Phase.ROLEPLAY_EXIT, R1Phase.CLOSING):
            with mock.patch.object(interview.machine, "phase", phase):
                self.assertEqual(interview._scene_block(rt), "phase", phase)
        face = SimpleNamespace(holding=False, tagged=False,
                               engine=SimpleNamespace(episode=object()))
        with mock.patch.object(interview, "_face", face):
            self.assertEqual(interview._scene_block(rt), "face")
        with mock.patch.object(interview, "_media_holding", True, create=True):
            self.assertEqual(interview._scene_block(rt), "media")
        self.presence(sim, faces=2)
        self.assertEqual(interview._scene_block(rt), "others_in_view")
        self.presence(sim)
        self.scene(sim)  # the newest packet lacks "compliments": true
        self.assertEqual(interview._scene_block(rt), "off")

    async def guard_for(self, sim: SimpleNamespace) -> tuple[Any, Any]:
        reply = sim.interview._latest_reply
        return reply, sim.interview._interviewer_guard_context(reply)

    def say(self, ctx: Any, text: str) -> str:
        guard = StreamGuard(ctx)
        return " ".join([*guard.feed(text), *guard.flush()]).strip()

    async def test_b2_kept_whole_with_an_offer_and_cut_without_one(self) -> None:
        # CHANGED (review B1): the model's own compliment is judged with nothing offered (it
        # goes); the code-built line is placed before the reply's question, once
        line = "Nice glasses, by the way. So tell me about your current role?"
        sim = await self.boot_scene("on", compliments="on")
        await self.offered(sim)
        _reply, ctx = await self.guard_for(sim)
        # CHANGED (review B1, round 2): the first sentence (the model's compliment) went, so no line
        # is placed
        self.assertEqual(self.say(ctx, line), "So tell me about your current role?")
        self.assertEqual(ctx.scene.kept, [])
        _reply, ctx = await self.guard_for(sim)
        self.assertEqual(self.say(ctx, "Insurance, nice. Why insurance?"),
                         "Insurance, nice. Nice glasses, by the way. Why insurance?")

        plain = await self.boot_scene("on", compliments="on")
        await self.ready(plain)
        await self.note_for(plain, "I work in retail sales at the moment.")
        _reply, ctx = await self.guard_for(plain)
        self.assertEqual(self.say(ctx, line), "So tell me about your current role?")

    async def test_b1_passes_unchanged(self) -> None:
        # CHANGED (review B1): the offer turn's code-built line goes in front of the question;
        # the reply itself passes unchanged
        line = ("Walk me through your selling style, and on top of that, how did you light up "
                "the pipeline?")
        sim = await self.boot_scene("on", compliments="on")
        await self.offered(sim)
        _reply, ctx = await self.guard_for(sim)
        # CHANGED (review B1, round 3): before a first sentence that is a question
        self.assertEqual(self.say(ctx, line), f"Nice glasses. {line}")

    async def test_read_live_per_sentence(self) -> None:
        sim = await self.boot_scene("on", compliments="on")
        await self.offered(sim)
        _reply, ctx = await self.guard_for(sim)
        self.scene(sim)  # the kill switch: the newest packet lacks the flag
        self.assertEqual(self.say(ctx, "Nice glasses, by the way. So what do you sell?"),
                         "So what do you sell?")

    async def test_an_offer_is_used_only_when_its_reply_is_said(self) -> None:
        sim = await self.boot_scene("on", compliments="on")
        await self.offered(sim)
        reply, _ctx = await self.guard_for(sim)
        sim.interview._interviewer_guard_context(reply)  # a second build (a retry, a discard)
        rt = sim.interview._scene
        self.assertEqual(rt.compliments.offers, 0)
        slot = SimpleNamespace(handle=SimpleNamespace(id="sp-1"), source="generate_reply",
                               reply=reply, finished_at=None)
        sim.interview._scene_after_bot_turn(40, slot, False, "So what do you sell?")
        self.assertEqual(rt.compliments.offers, 1)
        self.assertEqual(rt.compliments.given, [])
        self.assertEqual(self.rows(sim), [])  # no compliment said: no row

    async def test_a_said_compliment_is_recorded_once_with_its_row(self) -> None:
        sim = await self.boot_scene("on", compliments="on")
        await self.offered(sim)
        reply, ctx = await self.guard_for(sim)
        said = self.say(ctx, "So what do you sell?")  # CHANGED (review B1): the line is code's
        # CHANGED (review B1, round 3): before a first sentence that is a question
        self.assertEqual(said, "Nice glasses. So what do you sell?")
        slot = SimpleNamespace(handle=SimpleNamespace(id="sp-2"), source="generate_reply",
                               reply=reply, finished_at=None)
        sim.interview._scene_after_bot_turn(41, slot, False, said)
        await self.until(lambda: len(sim.posts) == 1)
        row = self.rows(sim)[0]
        self.assertEqual((row["kind"], row["subject"], row["episode_id"], row["source"]),
                         ("compliment", "glasses", "cp-1", "fixed"))
        self.assertEqual(row["note_id"], "1-2")
        rt = sim.interview._scene
        self.assertEqual(rt.compliments.subjects, {"glasses"})
        await self.until(lambda: any(path == KEEP_PATH for path, _ in sim.looks))
        self.assertIn("integrity_utterances", sim.interview._face_facts())
        # review B1 r3: a retried reply (its guard built again) cannot place the line twice,
        # and the same turn reported twice records the compliment once
        again = sim.interview._scene_guard_for(reply)
        self.assertIsNone(again.lead)
        retry = dataclasses.replace(ctx, scene=again)
        self.assertEqual(self.say(retry, "So what do you sell?"), "So what do you sell?")
        sim.interview._scene_after_bot_turn(41, slot, False, said)
        await self.settle()
        self.assertEqual(len(rt.compliments.given), 1)
        # no second unprompted offer
        await self.note_for(sim, "I have been in sales for four years.")
        later = sim.interview._latest_reply
        self.assertFalse(getattr(getattr(later, "scene", None), "unprompted", False))

    async def test_f3_a_scene_turn_without_its_guard_speaks_no_model_text(self) -> None:
        # review B1 r3 (F3): fail closed; the guard not built (None), its build throwing, or the
        # scene off after the reply was marked: the sight truth line only, never the model's text
        model = "You look great in that red kurta, by the way. So, what do you sell?"
        for how in ("none", "throws", "off"):
            with self.subTest(how=how):
                sim = await self.boot_scene("on")
                await self.ready(sim)
                prompt = await self.note_for(sim, "Hey, can you see me?")
                self.assertNotIn("camera check note", sim.interview._latest_reply.note or "")
                self.assertIn("camera check note", prompt)  # scene_used: the code's note
                reply = sim.interview._latest_reply
                if how == "none":
                    patch = mock.patch.object(sim.interview, "_scene_guard_for",
                                              return_value=None)
                elif how == "throws":
                    patch = mock.patch.object(sim.interview, "_scene_active",
                                              side_effect=RuntimeError("boom"))
                else:
                    sim.interview._scene_off()
                    patch = mock.patch.object(sim.interview, "_scene_off")
                with patch:
                    ctx = sim.interview._interviewer_guard_context(reply)
                self.assertTrue(ctx.scene is not None and ctx.scene.closed)
                said = self.say(ctx, model)
                for word in ("kurta", "red", "sell", "great"):
                    self.assertNotIn(word, said)
                truth = getattr(ctx.sight, "truth", None)
                if truth:
                    self.assertEqual(said, truth)
                else:
                    self.assertTrue(said)

    async def test_a_scene_turn_cuts_a_wrong_value_and_anything_forbidden(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        await self.note_for(sim, "What am I wearing?")
        # CHANGED (review B1, round 2): a scene turn says only the code-built answer, whatever the
        # model wrote
        from r1_lexy_compliment import SCENE_BRIDGES, SCENE_OPENERS

        for model in ("You're in a blue shirt.",
                      "You're in a red shirt, and you look beautiful. What else?",
                      "Is someone there helping you cheat? Okay.",
                      "Looks like a red shirt to me. Anything else?"):
            with self.subTest(model=model):
                _reply, ctx = await self.guard_for(sim)
                out = self.say(ctx, model)
                self.assertTrue(out.startswith(SCENE_OPENERS), out)
                self.assertTrue(out.endswith(SCENE_BRIDGES), out)
                for word in ("red", "beautiful", "cheat", "else"):
                    self.assertNotIn(word, out)


class TestSecondPerson(SceneSim):
    async def crowd(self, sim: SimpleNamespace) -> None:
        await self.ready(sim)
        self.presence(sim, faces=2)
        self.scene(sim, second_person="1-1", note_value=note(faces="2", other_people="yes"))

    async def test_spoken_only_by_the_driver(self) -> None:
        sim = await self.boot_scene("on")
        interview = sim.interview
        inside = {"on": False}
        handle = interview._handle_attention

        async def handle_spy(*args: Any, **kwargs: Any) -> Any:
            inside["on"] = True
            try:
                return await handle(*args, **kwargs)
            finally:
                inside["on"] = False

        interview._handle_attention = handle_spy  # type: ignore[method-assign]
        say = interview._say_text
        where: list[bool] = []

        async def say_spy(text: str, **kwargs: Any) -> Any:
            if kwargs.get("marker") == "L-SCENE-SECOND":
                where.append(inside["on"])
            return await say(text, **kwargs)

        interview._say_text = say_spy  # type: ignore[method-assign]

        async def failing(_messages: Any) -> str:
            raise RuntimeError("down")

        interview._scene_runner = failing
        with capture_r1_logs() as logs:
            await self.crowd(sim)
            self.assertNotIn("L-SCENE-SECOND", sim.markers)  # not from the packet handler
            await self.tick(sim, 1)
        self.assertEqual(where, [True])
        asked = [t for _at, who, t in sim.transcript if who == "Lexy" and t in SECOND_PERSON_FIXED]
        self.assertEqual(len(asked), 1)
        events = [(x.get("error_category"), x.get("schema")) for x in logs
                  if x.get("error_type") == "r1_lexy_scene"]
        self.assertIn(("ask", "spoken"), events)
        # once per appearance
        self.scene(sim, second_person="1-1", note_value=note(faces="2", other_people="yes"))
        await self.tick(sim, 1)
        self.assertEqual(sim.markers.count("L-SCENE-SECOND"), 1)

    # CHANGED (review pass 4): the ask is fixed text; the model is not asked for it
    async def test_the_ask_is_the_fixed_line_and_the_model_is_not_asked(self) -> None:
        from r1_lexy_compliment import SECOND_PERSON_FIXED

        sim = await self.boot_scene("on")
        calls: list[Any] = []

        async def runner(messages: Any) -> str:
            calls.append(messages)
            return "Quick check, is anyone there with you right now?"

        sim.interview._scene_runner = runner
        await self.crowd(sim)
        await self.tick(sim, 1)
        said = [t for _at, who, t in sim.transcript if who == "Lexy"]
        self.assertIn(SECOND_PERSON_FIXED[0], said)
        self.assertNotIn("Quick check, is anyone there with you right now?", said)
        self.assertEqual(calls, [])

    async def test_timing_wait_expire_defer_and_m044(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        interview, rt = sim.interview, sim.interview._scene
        self.scene(sim, second_person="1-1", note_value=note(faces="2", other_people="yes"))
        self.assertEqual(interview._scene_ask_state(rt), "wait")  # the presence says one face
        self.presence(sim, faces=2)
        self.assertEqual(interview._scene_ask_state(rt), "due")
        interview._scene_integrity_line("faces_multiple")
        self.assertEqual(interview._scene_ask_state(rt), "wait")
        sim.clock.advance(ASK_FRESH_SECONDS + 0.1)
        self.assertEqual(interview._scene_ask_state(rt), "expired")
        self.assertTrue(interview._scene_ask_due())
        await interview._scene_handle_attention()
        self.assertIsNone(rt.ask)
        # the mock call defers; afterwards a gone person makes it stale
        self.scene(sim, second_person="1-2", note_value=note(faces="2", other_people="yes"))
        with mock.patch.object(interview.machine, "phase", R1Phase.ROLEPLAY):
            self.assertFalse(interview._scene_ask_due())
            self.assertTrue(rt.ask.deferred)
        sim.clock.advance(120)
        self.presence(sim, faces=2)  # the watcher still sees two faces
        with mock.patch.object(interview.machine, "phase", R1Phase.WRAPUP):
            self.assertEqual(interview._scene_ask_state(rt), "due")  # deferred never expires
            self.presence(sim)
            self.assertEqual(interview._scene_ask_state(rt), "stale")

    async def window(self, words: int) -> tuple[SimpleNamespace, list[Any]]:
        sim = await self.boot_scene("on")
        sim.interview._scene_runner = None

        async def failing(_messages: Any) -> str:
            raise RuntimeError("down")

        sim.interview._scene_runner = failing
        await self.crowd(sim)
        await self.tick(sim, 1)
        self.assertIsNotNone(sim.interview._scene.window)
        with capture_r1_logs() as logs:
            text = await self.note_for(sim, " ".join(["yes"] * (words - 1) + ["sister."]))
        self.assertNotIn(SECOND_PERSON_NOTE, text)  # CHANGED (review B1, round 3; M2)
        self.assertIn("[second person check: code-built]", text)
        self.assertIsNone(sim.interview._scene.window)
        return sim, logs

    async def test_a_twelve_word_reply_is_held(self) -> None:
        sim, logs = await self.window(12)
        await self.until(lambda: any(r["speaker"] == "candidate" for r in self.rows(sim)))
        held = [r for r in self.rows(sim) if r["speaker"] == "candidate"]
        self.assertEqual(len(held), 1)
        self.assertEqual((held[0]["kind"], held[0]["episode_id"]), ("candidate_held", "sp-1-1"))
        self.assertNotIn("text", held[0])
        asks = [r for r in self.rows(sim) if r.get("kind") == "second_person_ask"]
        self.assertEqual((asks[0]["source"], asks[0]["note_id"]), ("fixed", "1-2"))

    async def test_a_thirteen_word_reply_is_not(self) -> None:
        sim, logs = await self.window(13)
        await self.settle()
        self.assertFalse([r for r in self.rows(sim) if r["speaker"] == "candidate"])
        events = [(x.get("error_category"), x.get("schema")) for x in logs
                  if x.get("error_type") == "r1_lexy_scene"]
        self.assertIn(("window", "long_turn"), events)


class TestRows(SceneSim):
    def slot(self, reply: Any = None, handle: str = "h-1") -> SimpleNamespace:
        return SimpleNamespace(handle=SimpleNamespace(id=handle), source="generate_reply",
                               reply=reply, finished_at=None)

    async def test_no_key_is_posted_twice_and_face_wins(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        interview = sim.interview
        self.assertTrue(interview._claim_utterance_key({"speaker": "bot",
                                                        "transcript_turn_index": 7}))
        reply = SimpleNamespace(scene=_ReplyScene(scene_turn=True, episode_id="sc-1",
                                                  note_id="1-1"))
        with capture_r1_logs() as logs:
            interview._scene_after_bot_turn(7, self.slot(reply), False, "You're in a blue shirt.")
        await self.settle()
        self.assertEqual(sim.posts, [])
        self.assertIn(("row", "duplicate"), [(x.get("error_category"), x.get("schema"))
                                             for x in logs])
        interview._scene_after_bot_turn(8, self.slot(reply), False, "You're in a blue shirt.")
        interview._scene_after_bot_turn(8, self.slot(reply), False, "You're in a blue shirt.")
        await self.until(lambda: len(sim.posts) >= 1)
        await self.settle()
        self.assertEqual(len(sim.posts), 1)
        row = self.rows(sim)[0]
        self.assertEqual((row["kind"], row["episode_id"], row["note_id"]),
                         ("scene_answer", "sc-1", "1-1"))
        self.assertNotIn("subject", row)

    async def test_a_tagged_line_wins_over_the_reply(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        interview, rt = sim.interview, sim.interview._scene
        from r1_lexy_scene import _Tag

        rt.tags["h-9"] = _Tag(kind="step_out", source="generated", note_id="1-1",
                              episode_id="sc-1")
        reply = SimpleNamespace(scene=_ReplyScene(scene_turn=True, episode_id="sc-1"))
        interview._scene_after_bot_turn(9, self.slot(reply, "h-9"), False, "Yes, I can see you.")
        await self.until(lambda: len(sim.posts) == 1)
        self.assertEqual(self.rows(sim)[0]["kind"], "step_out")

    async def test_a_hanging_poster_delays_nothing(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        never = asyncio.Event()

        async def hang(_body: Any) -> tuple[int, str]:
            await never.wait()
            return 200, "ok"

        sim.interview._scene.poster = hang
        reply = SimpleNamespace(scene=_ReplyScene(scene_turn=True, episode_id="sc-1"))
        sim.interview._scene_after_bot_turn(3, self.slot(reply), False, "You're in a blue shirt.")
        text = await asyncio.wait_for(self.note_for(sim, "I work in retail sales."), 10)
        self.assertNotIn("camera check note", text)
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})
        never.set()

    async def post_with_answer(self, answer: bytes, rows: list[dict[str, Any]]) -> Any:
        import r1_recorder
        from r1_face_episode import post_utterances, stored_rows

        class Client:
            def request(self, *_a: Any, **_k: Any) -> Any:
                return SimpleNamespace(status=200, headers={}, body=answer)

        with mock.patch.object(r1_recorder, "HttpClient", Client), \
                mock.patch.dict(os.environ, {"WORKER_CONTEXT_SECRET": "test-only"}):
            status, word = await post_utterances({"session_id": "s", "rows": rows})
        self.assertEqual(status, 200)
        return stored_rows(rows, word)

    def mixed(self) -> list[dict[str, Any]]:
        return [
            {"speaker": "bot", "transcript_turn_index": 4, "kind": "scene_answer"},
            {"speaker": "bot", "transcript_turn_index": 6, "kind": "compliment"},
            {"speaker": "candidate", "transcript_turn_index": 5, "kind": "candidate_held"},
            {"speaker": "bot", "transcript_turn_index": 8, "kind": "second_person_ask"},
            {"speaker": "bot", "transcript_turn_index": 10, "kind": "face_first"},
        ]

    async def test_inserted_equal_to_the_rows_counts_them_all(self) -> None:
        rows = self.mixed()
        self.assertEqual(await self.post_with_answer(b'{"ok":true,"inserted":5}', rows), rows)

    async def test_inserted_smaller_counts_only_the_older_kinds(self) -> None:
        kept = await self.post_with_answer(b'{"ok":true,"inserted":3}', self.mixed())
        self.assertEqual([r["kind"] for r in kept],
                         ["candidate_held", "second_person_ask", "face_first"])
        only_scene = [self.mixed()[0]]
        self.assertEqual(await self.post_with_answer(b'{"ok":true,"inserted":0}', only_scene),
                         [])

    async def test_inserted_missing_or_not_a_number_counts_as_before(self) -> None:
        rows = self.mixed()
        for answer in (b'{"ok":true}', b'{"ok":true,"inserted":"2"}', b'{"inserted":true}',
                       b"not json", b""):
            with self.subTest(answer=answer):
                self.assertEqual(await self.post_with_answer(answer, rows), rows)

    async def test_a_partial_200_is_never_retried_and_counts_no_scene_row(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        calls: list[Any] = []

        async def partial(body: Any) -> tuple[int, str]:
            calls.append(body)
            return 200, "partial"

        sim.interview._scene.poster = partial
        reply = SimpleNamespace(scene=_ReplyScene(scene_turn=True, episode_id="sc-1"))
        sim.interview._scene_after_bot_turn(3, self.slot(reply), False, "You're in a blue shirt.")
        await self.until(lambda: len(calls) == 1)
        await self.settle()
        self.assertEqual(len(calls), 1)
        self.assertEqual(sim.interview._face_facts(), {"integrity_utterances": 0})

    async def test_three_hook_failures_switch_the_scene_off(self) -> None:
        sim = await self.boot_scene("on")
        await self.ready(sim)
        interview = sim.interview
        with mock.patch.object(interview, "_sight_state", side_effect=RuntimeError("boom")):
            for _ in range(3):
                interview._scene_reply_note(SimpleNamespace(sight_turn=True,
                                                            candidate_index=1,
                                                            phase="icebreaker", note=""),
                                            "Can you see me?", lambda _p: None)
        self.assertIsNone(interview._scene)
        text = await self.note_for(sim, "I work in retail sales.")
        self.assertNotIn("camera check note", text)


if __name__ == "__main__":
    unittest.main()
