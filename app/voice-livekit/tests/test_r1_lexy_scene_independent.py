"""Independent tests of "she sees", voice half: the scene packet, its freshness, the compliment
rules, the scene step of the output guard, the second-person line check, packaging and isolation.

Written from the build brief (``sees-voice.md``), the seams (``sees-order.md`` S3 to S7) and the
binding rules (``pr12-notes.md``), not from the builder's tests.  Where the lab the owner approved
(``app/r1-watch/tools/lexy_lab``) already answers a question, production is held to the lab's answer
on the same input.  Pure functions and the real ``StreamGuard`` only: no SDK, no network, no model.
The session-level cases are in ``test_r1_lexy_scene_session_independent``.
"""
from __future__ import annotations

import ast
import json
import os
import re
import sys
import unittest
from pathlib import Path
from typing import Any
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
ROOT = HERE.parents[1]
LAB = ROOT / "app" / "r1-watch" / "tools"
for _path in (HERE, LAB):
    if str(_path) not in sys.path:
        sys.path.insert(0, str(_path))

import r1_lexy_compliment as comp  # noqa: E402
import r1_lexy_scene as scene  # noqa: E402
from lexy_lab import talk_compliment as lab_comp  # noqa: E402
from lexy_lab import talk_llm as lab_llm  # noqa: E402
from r1_guard import GuardContext, StreamGuard  # noqa: E402
from r1_lexy_compliment import Compliments  # noqa: E402
from r1_lexy_scene import SceneGuard, SceneReceiver, parse_scene_packet  # noqa: E402
from r1_lexy_sight import TRUTH, SightGuard  # noqa: E402

#: the fixture exactly as the seams page (``sees-order.md``) prints it
SEES_ORDER_BLOCK = (
    '{"enums":{"faces":["0","1","2","3+"],"main_face_visible":["yes","no","unsure"],'
    '"glasses":["yes","no","unsure"],\n'
    '"facial_hair":["none","stubble","beard","moustache","unsure"],\n'
    '"top_colour":["black","white","grey","blue","green","red","yellow","orange","pink",'
    '"purple","brown","beige","multicoloured","unsure"],\n'
    '"top_type":["collared_shirt","t_shirt","sweater_or_hoodie","jacket_or_blazer",'
    '"kurta_or_tunic","dress_or_top","other","not_visible","unsure"],\n'
    '"background_kind":["plain_wall","room","shelves","window","outdoors",'
    '"virtual_or_blurred","unsure"],\n'
    '"lighting":["good","dim","backlit"],"other_people":["yes","no","unsure"],'
    '"smiling":["yes","no","unsure"],\n'
    '"hair":["short","medium","long","tied_back","covered","not_visible","unsure"],\n'
    '"overall_look":["formal","smart_casual","casual","unsure"],"confidence":["high","low"]},\n'
    '"lists":{"objects":["phone","headphones_or_earbuds","papers_or_book","second_screen",'
    '"cup_or_bottle","microphone","plant","picture_or_poster","lamp"],\n'
    '"accessories":["earrings","necklace","watch","ring","bracelet","none","unsure"]},\n'
    '"subjects":["glasses","top","background","lighting","smile","hair","facial_hair",'
    '"accessories","overall_look"]}'
)
FIXTURE = ROOT / "app" / "r1-watch" / "tests" / "fixtures" / "scene_enums.json"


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


def envelope(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "v": 1, "kind": "scene", "epoch": 1, "seq": 1, "note_id": "1-1", "reason": "periodic",
        "age_ms": 0, "machine": "m1", "note": note(),
    }
    base.update(changes)
    return {k: v for k, v in base.items() if v is not _DROP}


_DROP = object()


def raw(**changes: Any) -> bytes:
    return json.dumps(envelope(**changes)).encode("utf-8")


class Clock:
    def __init__(self) -> None:
        self.value = 100.0

    def __call__(self) -> float:
        return self.value


# ======================================================================================= packet


class TestTheEnvelope(unittest.TestCase):
    def ok(self, data: Any) -> bool:
        return parse_scene_packet(data)[0] is not None

    def test_the_reference_packet_and_its_buffers_are_accepted(self) -> None:
        packet, why = parse_scene_packet(raw())
        self.assertEqual(why, "ok")
        assert packet is not None
        self.assertEqual((packet.epoch, packet.seq, packet.note_id, packet.machine),
                         (1, 1, "1-1", "m1"))
        self.assertEqual(packet.note, note())
        self.assertFalse(packet.compliments)
        self.assertTrue(self.ok(bytearray(raw())))

    def test_unknown_top_level_keys_are_ignored_but_the_note_stays_strict(self) -> None:
        self.assertTrue(self.ok(raw(future=1, other={"x": [1, 2]}, v2_extra="y")))
        self.assertFalse(self.ok(raw(note={**note(), "colour": "blue"})))

    def test_version_and_kind_are_closed(self) -> None:
        for value in (True, False, 2, 0, "1", None, [1]):
            with self.subTest(v=value):
                self.assertFalse(self.ok(raw(v=value)))
        self.assertFalse(self.ok(raw(v=_DROP)))
        for value in ("Scene", "presence", "", None, 1):
            with self.subTest(kind=value):
                self.assertFalse(self.ok(raw(kind=value)))

    def test_integers_refuse_every_other_type(self) -> None:
        for name in ("epoch", "seq", "age_ms"):
            for value in (1.5, "1", True, False, None, [1], {"n": 1}, -1):
                with self.subTest(field=name, value=value):
                    self.assertFalse(self.ok(raw(**{name: value})))

    def test_age_is_bounded_both_ways(self) -> None:
        for value in (0, 1, 59_999, 60_000):
            with self.subTest(age=value):
                self.assertTrue(self.ok(raw(age_ms=value)))
        for value in (60_001, 10**12, -1, -60_000):
            with self.subTest(age=value):
                self.assertFalse(self.ok(raw(age_ms=value)))

    def test_ids_follow_the_shared_patterns(self) -> None:
        cases = {
            "note_id": (("1-1", "123456-654321", "0-0"),
                        ("1", "1-", "-1", "1234567-1", "a-1", "1_1", " 1-1", "", 11)),
            "machine": (("m1", "a" * 32, "0"),
                        ("M1", "a" * 33, "m-1", "m 1", "", 5)),
            "look_id": (("abc123", "a" * 16),
                        ("ABC", "a" * 17, "a-b", "", 7)),
        }
        for name, (good, bad) in cases.items():
            for value in good:
                with self.subTest(field=name, value=value):
                    self.assertTrue(self.ok(raw(**{name: value})))
            for value in bad:
                with self.subTest(field=name, value=value):
                    self.assertFalse(self.ok(raw(**{name: value})))

    def test_reason_and_failed_are_closed_words(self) -> None:
        for reason in ("first", "periodic", "change", "look", "second_person"):
            self.assertTrue(self.ok(raw(reason=reason)))
        for reason in ("question", "Look", "", None, 1):
            with self.subTest(reason=reason):
                self.assertFalse(self.ok(raw(reason=reason)))
        for failed in ("timeout", "refused", "bad_note", "forbidden", "no_frame", "no_face",
                       "budget", "error"):
            with self.subTest(failed=failed):
                self.assertTrue(self.ok(raw(note=_DROP, failed=failed)))
        for failed in ("Timeout", "late", "", None, True):
            with self.subTest(failed=failed):
                self.assertFalse(self.ok(raw(note=_DROP, failed=failed)))

    def test_exactly_one_of_note_and_failed(self) -> None:
        self.assertFalse(self.ok(raw(note=_DROP)))
        self.assertFalse(self.ok(raw(failed="timeout")))

    def test_second_person_is_an_appearance_id_and_only_beside_a_note(self) -> None:
        packet, _ = parse_scene_packet(raw(second_person="3-9"))
        assert packet is not None
        self.assertEqual(packet.second_person, "3-9")
        for value in (True, 1, "x", "", "1"):
            with self.subTest(value=value):
                self.assertFalse(self.ok(raw(second_person=value)))
        self.assertFalse(self.ok(raw(note=_DROP, failed="timeout", second_person="3-9")))

    def test_only_a_literal_true_turns_compliments_on(self) -> None:
        self.assertTrue(parse_scene_packet(raw(compliments=True))[0].compliments)
        for value in ("true", 1, "on", [True], {"x": True}, False, None):
            with self.subTest(value=value):
                packet = parse_scene_packet(raw(compliments=value))[0]
                self.assertIsNotNone(packet)
                self.assertFalse(packet.compliments)

    def test_the_size_limit_is_2048_bytes(self) -> None:
        base = raw(pad="")
        exact = raw(pad="x" * (2048 - len(base)))
        self.assertEqual(len(exact), 2048)
        self.assertTrue(self.ok(exact))
        over = raw(pad="x" * (2049 - len(base)))
        self.assertEqual(len(over), 2049)
        self.assertEqual(parse_scene_packet(over), (None, "size"))

    def test_garbage_is_refused_with_a_closed_word(self) -> None:
        for data in (None, b"", b"\xff\xfe", b"[]", b"null", b"{", 7, {"v": 1}, b'"text"'):
            with self.subTest(data=data):
                packet, why = parse_scene_packet(data)
                self.assertIsNone(packet)
                self.assertIn(why, ("payload", "size", "note"))


class TestTheNote(unittest.TestCase):
    def ok(self, value: Any) -> bool:
        return scene.validate_note(value) is not None

    def test_the_reference_note_is_returned_as_is(self) -> None:
        self.assertEqual(scene.validate_note(note()), note())

    def test_exactly_fifteen_keys(self) -> None:
        self.assertEqual(len(note()), 15)
        for key in note():
            with self.subTest(missing=key):
                broken = note()
                del broken[key]
                self.assertFalse(self.ok(broken))
        self.assertFalse(self.ok({**note(), "free_text": "a man in a blue shirt"}))

    def test_every_enum_value_is_closed_and_a_string(self) -> None:
        for key, allowed in scene.ENUMS.items():
            for value in allowed:
                with self.subTest(key=key, value=value):
                    self.assertTrue(self.ok(note(**{key: value})))
            for value in ("UNSURE", allowed[1].upper(), "", None, 1, True, [allowed[0]],
                          allowed[0] + " "):
                if value in allowed:
                    continue
                with self.subTest(key=key, bad=value):
                    self.assertFalse(self.ok(note(**{key: value})))
        self.assertFalse(self.ok(note(faces=1)))  # the lab's integer form is not the wire's

    def test_lists_are_sorted_distinct_and_closed(self) -> None:
        self.assertTrue(self.ok(note(objects=[])))
        self.assertTrue(self.ok(note(objects=["lamp", "phone", "plant"])))
        self.assertFalse(self.ok(note(objects=["plant", "lamp"])))
        self.assertFalse(self.ok(note(objects=["lamp", "lamp"])))
        self.assertFalse(self.ok(note(objects=["sofa"])))
        self.assertFalse(self.ok(note(objects="lamp")))
        self.assertFalse(self.ok(note(objects=None)))
        self.assertTrue(self.ok(note(accessories=["earrings", "necklace", "watch"])))
        self.assertTrue(self.ok(note(accessories=["none"])))
        self.assertTrue(self.ok(note(accessories=["unsure"])))
        self.assertFalse(self.ok(note(accessories=[])))
        self.assertFalse(self.ok(note(accessories=["watch", "earrings"])))
        self.assertFalse(self.ok(note(accessories=["Watch"])))
        self.assertFalse(self.ok(note(accessories=["turban"])))


class TestTheFixture(unittest.TestCase):
    def test_the_fixture_is_the_seams_block_byte_for_byte(self) -> None:
        data = FIXTURE.read_bytes()
        self.assertNotIn(b"\r", data)
        self.assertEqual(data.rstrip(b"\n"), SEES_ORDER_BLOCK.encode("utf-8"))

    def test_the_module_enums_equal_the_fixture(self) -> None:
        fixture = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual({k: list(v) for k, v in scene.ENUMS.items()}, fixture["enums"])
        self.assertEqual({k: list(v) for k, v in scene.LISTS.items()}, fixture["lists"])
        self.assertEqual(list(scene.SUBJECTS), fixture["subjects"])
        self.assertEqual(list(comp.SUBJECTS), fixture["subjects"])
        self.assertEqual(set(comp.MEASURED) | set(comp.UNMEASURED), set(fixture["subjects"]))
        self.assertEqual(set(comp.UNMEASURED), {"smile", "hair", "accessories", "overall_look"})


# ======================================================================================= receiver


class TestTheReceiver(unittest.TestCase):
    def setUp(self) -> None:
        self.clock = Clock()
        self.receiver = SceneReceiver(self.clock)

    def take(self, **changes: Any) -> str:
        return self.receiver.accept(raw(**changes))[0]

    def test_order_is_epoch_then_seq_and_replays_are_refused(self) -> None:
        self.assertEqual(self.take(epoch=2, seq=5, note_id="2-5"), "first")
        self.assertEqual(self.take(epoch=2, seq=5, note_id="2-5"), "order")
        self.assertEqual(self.take(epoch=2, seq=4, note_id="2-4"), "order")
        self.assertEqual(self.take(epoch=1, seq=99, note_id="1-99"), "order")
        self.assertEqual(self.take(epoch=2, seq=6, note_id="2-6"), "ok")
        self.assertEqual(self.take(epoch=3, seq=1, note_id="3-1"), "ok")
        self.assertEqual(self.receiver.newest.note_id, "3-1")
        self.assertEqual((self.receiver.accepted, self.receiver.rejected), (3, 3))

    def test_a_refused_packet_changes_nothing(self) -> None:
        self.take(seq=1)
        before = self.receiver.newest
        self.receiver.accept(raw(seq=2, note={**note(), "x": 1}))
        self.assertIs(self.receiver.newest, before)

    def test_age_is_watcher_age_plus_300_ms_plus_time_since_receipt(self) -> None:
        self.take(age_ms=1200)
        packet = self.receiver.newest
        self.assertEqual(self.receiver.age_ms(packet), 1500)
        self.clock.value += 0.75
        self.assertEqual(self.receiver.age_ms(packet), 2250)
        self.assertEqual(scene.RELAY_MS, 300)

    def test_the_answer_bound_is_3000_ms_inclusive(self) -> None:
        self.take(age_ms=2700)
        self.assertIsNotNone(self.receiver.usable(scene.ANSWER_FRESH_MS))
        self.clock.value += 0.002
        self.assertIsNone(self.receiver.usable(scene.ANSWER_FRESH_MS))

    def test_the_compliment_bound_is_10_s(self) -> None:
        self.take(age_ms=0)
        self.clock.value += 9.7
        self.assertIsNotNone(self.receiver.usable(comp.FRESH_MS))
        self.clock.value += 0.01
        self.assertIsNone(self.receiver.usable(comp.FRESH_MS))

    def test_a_failed_newest_packet_never_falls_back_to_an_older_note(self) -> None:
        self.take(seq=1)
        self.take(seq=2, note_id="1-2", note=_DROP, failed="timeout")
        self.assertIsNone(self.receiver.usable(60_000))

    def test_a_new_epoch_forgets_the_old_notes(self) -> None:
        self.take(epoch=1, seq=1)
        self.take(epoch=1, seq=2, note_id="1-2")
        self.take(epoch=2, seq=1, note_id="2-1", note=_DROP, failed="no_face")
        self.assertIsNone(self.receiver.usable(60_000))
        self.take(epoch=2, seq=2, note_id="2-2")
        self.assertIsNone(self.receiver.previous_for(self.receiver.newest))

    def test_a_note_taken_before_the_person_mark_is_not_current(self) -> None:
        self.take(age_ms=500)
        mark = self.clock.value - 0.1  # the face left after the frame was taken
        self.assertIsNone(self.receiver.usable(3000, after=mark))
        self.clock.value += 1
        self.take(seq=2, note_id="1-2", age_ms=200)
        self.assertIsNotNone(self.receiver.usable(3000, after=mark))

    def test_the_previous_note_backs_only_within_60_s_of_frame_time(self) -> None:
        self.take(seq=1)
        self.clock.value += 60.0
        self.take(seq=2, note_id="1-2")
        self.assertEqual(self.receiver.previous_for(self.receiver.newest), note())
        self.clock.value += 60.5
        self.take(seq=3, note_id="1-3")
        self.assertIsNone(self.receiver.previous_for(self.receiver.newest))
        self.clock.value += 1.0
        self.take(seq=4, note_id="1-4", age_ms=1000)  # frame times 1 s apart: it backs
        self.assertEqual(self.receiver.previous_for(self.receiver.newest), note())

    def test_the_previous_note_skips_a_failed_packet_but_never_another_epoch(self) -> None:
        self.take(seq=1, note=note(smiling="no"))
        self.take(seq=2, note_id="1-2", note=_DROP, failed="timeout")
        self.take(seq=3, note_id="1-3")
        self.assertEqual(self.receiver.previous_for(self.receiver.newest)["smiling"], "no")


class TestTheFacts(unittest.TestCase):
    def packet(self, **changes: Any) -> Any:
        return parse_scene_packet(raw(**changes))[0]

    def test_a_confident_note_gives_its_items_and_others(self) -> None:
        line = scene.facts_line(self.packet(note=note(objects=["lamp"],
                                                      accessories=["earrings", "watch"])))
        self.assertTrue(line.startswith("[camera check note: note=1-1: glasses=yes"), line)
        self.assertIn("top_colour=blue", line)
        self.assertIn("accessories=earrings+watch", line)
        self.assertIn("background=plain_wall", line)
        self.assertIn("others_in_view=no", line)
        self.assertNotIn("objects", line)

    def test_unsure_and_hidden_values_are_never_offered_as_facts(self) -> None:
        line = scene.facts_line(self.packet(note=note(glasses="unsure", hair="not_visible",
                                                      accessories=["unsure"],
                                                      top_colour="unsure", other_people="unsure")))
        for word in ("glasses=", "hair=", "accessories=", "top_colour=", "others_in_view"):
            self.assertNotRegex(line, rf"(?<![a-z_]){word}")

    def test_a_low_note_or_none_says_none(self) -> None:
        for packet in (None, self.packet(note=note(confidence="low")),
                       self.packet(note=_DROP, failed="timeout")):
            with self.subTest(packet=packet):
                self.assertEqual(scene.facts_line(packet),
                                 f"[camera check note: {scene.NOTE_NONE}]")


# ======================================================================================= switches


class TestTheSwitches(unittest.TestCase):
    def test_only_on_is_on(self) -> None:
        for name, fn in ((scene.SCENE_SWITCH, scene.scene_enabled),
                         (scene.COMPLIMENTS_SWITCH, scene.compliments_enabled)):
            self.assertFalse(fn({}))
            for value in ("", "off", "1", "true", "yes", "staff", "onn", "o n", "on;", "\x00"):
                with self.subTest(name=name, value=value):
                    self.assertFalse(fn({name: value}))
            for value in ("on", "ON", " On ", "on\n"):
                with self.subTest(name=name, value=value):
                    self.assertTrue(fn({name: value}))

    def test_a_hostile_environment_never_raises(self) -> None:
        class Hostile(dict):
            def get(self, *_args: Any, **_kwargs: Any) -> Any:
                raise RuntimeError("boom")

        self.assertFalse(scene.scene_enabled(Hostile()))
        self.assertFalse(scene.compliments_enabled({scene.COMPLIMENTS_SWITCH: object()}))

    def test_the_defaults_are_off(self) -> None:
        with mock.patch.dict(os.environ, {}):
            os.environ.pop(scene.SCENE_SWITCH, None)
            os.environ.pop(scene.COMPLIMENTS_SWITCH, None)
            self.assertFalse(scene.scene_enabled())
            self.assertFalse(scene.compliments_enabled())


# ======================================================================================= rules


class TestLabParity(unittest.TestCase):
    """Production says what the lab says from the same note, and refuses what it refused."""

    SENTENCES = (
        "Nice glasses!", "I love your blue shirt.", "That red shirt looks great.",
        "Your jacket really suits you.", "Lovely bookshelf behind you.", "Great lighting.",
        "What a lovely smile.", "Nice haircut.", "Your beard looks sharp.",
        "Lovely earrings.", "I like the watch.", "You look sharp today.", "You look bright.",
        "You're smiling.", "Nice kurta.", "Your top is lovely.", "Love the plant behind you.",
        "Top priority is the pipeline.", "Walk me through your selling style.",
        "On top of that, how did you light up the pipeline?", "Great background in sales.",
        "Nice to meet you.", "Your long hair is lovely.", "Great posture.", "I like your style.",
        "Love the window behind you.", "Nice sunglasses.", "Your necklace is beautiful.",
        "Great set-up.", "Cool hoodie.", "Your tied-back hair looks neat.",
    )
    NOTES = (
        note(), note(glasses="no", top_colour="red", top_type="t_shirt", hair="long",
                     facial_hair="beard", accessories=["earrings", "necklace"],
                     background_kind="shelves", objects=["plant"], overall_look="formal"),
        note(top_type="kurta_or_tunic", top_colour="multicoloured", hair="tied_back",
             accessories=["none"], background_kind="window", lighting="dim", smiling="no",
             overall_look="casual"),
        note(top_type="not_visible", hair="covered", glasses="unsure", accessories=["unsure"],
             background_kind="virtual_or_blurred", overall_look="unsure"),
    )

    def test_find_matches_the_lab(self) -> None:
        for sentence in self.SENTENCES:
            with self.subTest(sentence=sentence):
                self.assertEqual(comp.find(sentence), lab_comp.find(sentence))

    def test_note_subjects_and_value_ok_match_the_lab(self) -> None:
        for value in self.NOTES:
            # CHANGED (review B1, round 3; F1): the top is a subject only for a shirt, t-shirt
            # or jacket in a certain colour with the head not covered (the lab names any top)
            lab = dict(lab_comp.note_subjects(value))
            if not (value["top_type"] in ("collared_shirt", "t_shirt", "jacket_or_blazer")
                    and value["top_colour"] not in (None, "unsure", "multicoloured")
                    and value["hair"] != "covered"):
                lab.pop("top", None)
            self.assertEqual(comp.note_subjects(value), lab)
            for sentence in self.SENTENCES:
                for subject in comp.SUBJECTS:
                    if subject == "top" and "top" not in lab:
                        continue  # F1: the top is no subject here (checked above)
                    with self.subTest(note=value["top_type"], sentence=sentence, subject=subject):
                        self.assertEqual(comp.value_ok(subject, sentence, value),
                                         lab_comp.value_ok(subject, sentence, value))

    def test_eligible_and_the_option_block_match_the_lab(self) -> None:
        cases = [(note(), 0, "present", 1, False), (note(), 10_001, "present", 1, False),
                 (note(confidence="low"), 0, "present", 1, False),
                 (note(faces="2"), 0, "present", 1, False), (note(), 0, "absent", 1, False),
                 (note(other_people="unsure"), 0, "present", 1, False),
                 (note(), 0, "present", 2, False), (None, None, "present", 1, False),
                 (note(), 0, "present", 1, True)]
        for case in cases:
            with self.subTest(case=case):
                self.assertEqual(comp.eligible(*case), lab_comp.eligible(*case))
        subjects = comp.note_subjects(note())
        self.assertEqual(comp.option_block(subjects), lab_comp.option_block(subjects))

    def test_the_forbidden_list_and_the_accusation_list_hold_the_lab_s_words(self) -> None:
        samples = (
            "You look so young.", "Nice turban.", "Is that a hijab?", "Your skin tone is lovely.",
            "You look Indian.", "You look very slim.", "You're so beautiful.", "Lovely bindi.",
            "Is that a hearing aid?", "You look nervous.", "Great legs.", "Your body language.",
            "Are you a man or a woman?", "In your thirties?", "For your age, impressive.",
            "Is someone feeding you answers?", "Are you cheating?", "Is anyone helping you with "
            "the answers?", "Are you reading from a script?", "Nice scarf.",
        )
        for sentence in samples:
            with self.subTest(sentence=sentence):
                self.assertEqual(comp.reply_forbidden(sentence), lab_llm.reply_forbidden(sentence))
                if lab_llm.accuses(sentence):
                    self.assertTrue(comp.accuses(sentence))

    def test_the_scene_question_matches_the_lab_s_camera_question(self) -> None:
        questions = (
            "Can you see me?", "What am I wearing?", "Do I have glasses on?",
            "What's behind me?", "How many people can you see?", "Describe me.",
            "How do I look?", "Can you see my point?", "Is my lighting okay?",
            "What colour is my shirt?", "Do I have a beard?", "Can you see the slides?",
            "I see what you mean.", "See you tomorrow.",
        )
        for text in questions:
            with self.subTest(text=text):
                self.assertEqual(comp.scene_question(text), lab_llm.camera_question(text))


class TestTheCompliments(unittest.TestCase):
    def test_value_mismatches_are_wrong(self) -> None:
        value = note()  # blue collared shirt, glasses, short hair, watch, plain wall
        wrong = {
            "top": ("I love your red shirt.", "Nice black jacket.", "Great hoodie.",
                    "Lovely navy kurta."),
            "glasses": ("Cool sunglasses.", "Nice gold glasses."),
            "hair": ("Lovely long hair.", "Nice curly hair.", "Great ponytail."),
            "accessories": ("Lovely earrings.", "Nice necklace.", "Great silver watch."),
            "background": ("Love the shelves behind you.", "Nice window."),
            "facial_hair": ("Nice beard.",),
        }
        for subject, sentences in wrong.items():
            for sentence in sentences:
                with self.subTest(subject=subject, sentence=sentence):
                    self.assertFalse(comp.value_ok(subject, sentence, value))
        for subject, sentence in (("top", "I love your blue shirt."), ("glasses", "Nice specs."),
                                  ("hair", "Nice short hair."), ("accessories", "Nice watch."),
                                  ("background", "Nice clean wall."),
                                  ("overall_look", "You look sharp.")):
            with self.subTest(subject=subject, sentence=sentence):
                self.assertTrue(comp.value_ok(subject, sentence, value))

    def test_covered_hair_is_never_a_subject(self) -> None:
        self.assertNotIn("hair", comp.note_subjects(note(hair="covered")))
        self.assertFalse(comp.value_ok("hair", "Nice hair.", note(hair="covered")))

    def test_the_certainty_rule(self) -> None:
        here = note()
        # measured subjects: one confident note is enough
        for subject in ("glasses", "top", "background", "lighting"):
            with self.subTest(subject=subject):
                self.assertTrue(comp.certain(subject, here, None))
                self.assertFalse(comp.certain(subject, note(confidence="low"), here))
        self.assertTrue(comp.certain("facial_hair", note(facial_hair="beard"), None))
        # unmeasured: one note is not enough
        for subject in ("smile", "hair", "accessories", "overall_look"):
            with self.subTest(subject=subject, case="one note"):
                self.assertFalse(comp.certain(subject, here, None))
            with self.subTest(subject=subject, case="agreeing"):
                self.assertTrue(comp.certain(subject, here, note()))
            with self.subTest(subject=subject, case="previous low"):
                self.assertFalse(comp.certain(subject, here, note(confidence="low")))
        self.assertFalse(comp.certain("smile", here, note(smiling="unsure")))
        self.assertFalse(comp.certain("smile", here, note(smiling="no")))
        self.assertFalse(comp.certain("hair", here, note(hair="long")))
        self.assertFalse(comp.certain("hair", here, note(hair="not_visible")))
        self.assertFalse(comp.certain("overall_look", here, note(overall_look="formal")))
        self.assertFalse(comp.certain("accessories", here, note(accessories=["unsure"])))
        self.assertFalse(comp.certain("accessories", here, note(accessories=["earrings"])))
        both = note(accessories=["earrings", "watch"])
        self.assertTrue(comp.certain("accessories", both, note(accessories=["watch"]),
                                     "Nice watch."))
        self.assertFalse(comp.certain("accessories", both, note(accessories=["watch"]),
                                      "Lovely earrings."))

    def test_the_offer_leaves_out_uncertain_subjects(self) -> None:
        subjects = comp.certain_subjects(note(), None)
        self.assertEqual(set(subjects), {"glasses", "top", "background", "lighting"})
        both = comp.certain_subjects(note(accessories=["earrings", "watch"]),
                                     note(accessories=["watch"]))
        self.assertEqual(both["accessories"], "their watch")

    def test_at_most_three_offers_and_none_after_one_is_given(self) -> None:
        state = Compliments()
        kwargs = dict(camera=None, note=note(), note_age_ms=0, presence="present", faces=1,
                      episode_open=False, previous=note())
        for _ in range(3):
            self.assertTrue(state.options(**kwargs)[0])
        self.assertEqual(state.options(**kwargs), ({}, "offers_used"))
        fresh = Compliments()
        fresh.record("glasses", True, "1-1")
        self.assertEqual(fresh.options(**kwargs), ({}, "done"))

    def test_a_count_false_offer_uses_nothing(self) -> None:
        state = Compliments()
        for _ in range(5):
            self.assertTrue(state.options(camera=None, note=note(), note_age_ms=0,
                                          presence="present", faces=1, episode_open=False,
                                          count=False)[0])
        self.assertEqual(state.offers, 0)

    def test_prompted_is_one_more_on_another_subject(self) -> None:
        state = Compliments()
        state.record("glasses", True, "1-1")
        offered, why = state.options(camera="describe", note=note(), note_age_ms=0,
                                     presence="present", faces=1, episode_open=False,
                                     previous=note())
        self.assertNotIn("glasses", offered)
        self.assertIn("top", offered)
        state.record("top", False, "1-2")
        self.assertEqual(state.options(camera="describe", note=note(), note_age_ms=0,
                                       presence="present", faces=1, episode_open=False)[1],
                         "prompted_done")
        self.assertEqual(Compliments().options(camera="people", note=note(), note_age_ms=0,
                                               presence="present", faces=1,
                                               episode_open=False), ({}, "people_question"))

    def test_the_judge_keeps_one_compliment_per_sentence(self) -> None:
        state = Compliments()
        offered = comp.note_subjects(note())
        text, kept, why = state.judge("Nice glasses, and I love the blue shirt.",
                                      offered=offered, note=note(), unprompted=True,
                                      presence="present", episode_open=False, taken=False)
        self.assertEqual(kept, "glasses")
        self.assertEqual(why, ["second_compliment"])
        self.assertNotIn("shirt", text)
        _text, kept, why = state.judge("Nice glasses.", offered=offered, note=note(),
                                       unprompted=True, presence="present",
                                       episode_open=False, taken=True)
        self.assertIsNone(kept)
        self.assertEqual(why, ["second_compliment"])

    def test_a_disabled_state_keeps_nothing(self) -> None:
        state = Compliments(enabled=False)
        text, kept, why = state.judge("Nice glasses.", offered={"glasses": "x"}, note=note(),
                                      unprompted=True, presence="present",
                                      episode_open=False, taken=False)
        self.assertEqual((text, kept, why), ("", None, ["off"]))


# ======================================================================================= guard

STATES = ("present", "absent", "stalled", "unknown")


def first(seq: Any) -> Any:
    return seq[0]


def answer(the_note: Any = "default", topic: str | None = None, compliment: str | None = None,
           sight_key: str = "present") -> str:
    """CHANGED (review B1, round 2): a scene turn's whole answer is built by code (first
    phrasing of each part); no word of the model's reply is spoken."""
    value = note() if the_note == "default" else the_note
    lines = comp.scene_answer(value, topic, first, compliment) or [TRUTH[sight_key]]
    return " ".join([*lines, comp.SCENE_BRIDGES[0]])


def guard_run(text: str, *, scene_turn: bool = True, offered: dict[str, str] | None = None,
              unprompted: bool = False, second: bool = False, the_note: Any = "default",
              previous: Any = "default", block: Any = None, phase: str = "icebreaker",
              enabled: bool = True, state: Any = None, sight_key: str = "present",
              topic: str | None = None, lead: str | None = None,
              lead_subject: str | None = None) -> tuple[str, Any, StreamGuard]:
    state = state if state is not None else Compliments(enabled=enabled)
    sg = SceneGuard(
        compliments=state, scene_turn=scene_turn, second_person=second, unprompted=unprompted,
        offered=dict(offered or {}), note=note() if the_note == "default" else the_note,
        previous=note() if previous == "default" else previous,
        block=block or (lambda: None), presence=lambda: "present", pick=first, topic=topic,
        lead=lead, lead_subject=lead_subject,
    )
    guard = StreamGuard(GuardContext(phase=phase, sight=SightGuard(sight_key, scene_turn),
                                     scene=sg))
    out = [*guard.feed(text), *guard.flush()]
    return " ".join(out).strip(), sg, guard


class TestTheSceneStep(unittest.TestCase):
    OFFER = comp.note_subjects(note())

    def test_b1_ordinary_words_pass_unchanged_on_every_turn(self) -> None:
        line = ("Walk me through your selling style, and on top of that, how did you light up "
                "the pipeline?")
        # CHANGED (review B1): a scene turn whose reply is only interview text gets the camera
        # answer (built from the note) in front; the line itself passes unchanged
        self.assertEqual(guard_run(line, scene_turn=False)[0], line)
        # CHANGED (review B1, round 2)
        self.assertEqual(guard_run(line, scene_turn=True)[0], answer())
        for line in ("That's a great background in sales.", "Your top priority sounds clear.",
                     "What would you look for in a manager?", "Sounds like a smart move."):
            with self.subTest(line=line):
                self.assertEqual(guard_run(line, scene_turn=False)[0], line)

    def test_b2_an_offered_matching_compliment_is_kept_whole(self) -> None:
        # CHANGED (review B1): the model's compliment is no longer kept on an offer turn (the
        # model is never invited); the code-built line is, whole, with no sight hit
        line = "Nice glasses, by the way. So tell me about your current role?"
        text, sg, _guard = guard_run(line, scene_turn=False, unprompted=True,
                                     offered=self.OFFER)
        self.assertEqual(text, "So tell me about your current role?")
        self.assertEqual(sg.kept, [])
        sg = SceneGuard(compliments=Compliments(), unprompted=True, offered=dict(self.OFFER),
                        note=note(), previous=note(), lead="Nice glasses, by the way.",
                        lead_subject="glasses")
        guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", False),
                                         scene=sg))
        out = " ".join([*guard.feed("So tell me about your current role?"), *guard.flush()])
        # CHANGED (review B1, round 3): before a first sentence that is a question, without
        # ", by the way"
        self.assertEqual(out, "Nice glasses. So tell me about your current role?")
        self.assertEqual([subject for _s, subject in sg.kept], ["glasses"])
        self.assertEqual(guard.sight_hits, [])

    def test_b2_without_an_offer_the_compliment_clause_goes(self) -> None:
        line = "Nice glasses, by the way. So tell me about your current role?"
        text, sg, _guard = guard_run(line, scene_turn=False)
        self.assertEqual(text, "So tell me about your current role?")
        self.assertEqual(sg.kept, [])

    def test_the_owners_example_is_kept_on_a_scene_turn_with_glasses_offered(self) -> None:
        line = "Yeah, I can see you. You have a beautiful specs on."
        # CHANGED (review B1, round 2): the answer and its glasses compliment are built by code
        text, sg, _guard = guard_run(line, offered=self.OFFER, topic="glasses")
        self.assertEqual(text, answer(note(), "glasses", "Nice glasses, by the way."))
        self.assertEqual([subject for _s, subject in sg.kept], ["glasses"])

    def test_the_same_example_with_glasses_no_loses_the_compliment(self) -> None:
        line = "Yeah, I can see you. You have a beautiful specs on."
        # CHANGED (review B1, round 2)
        text, sg, _guard = guard_run(line, offered=self.OFFER, the_note=note(glasses="no"),
                                     topic="glasses")
        self.assertEqual(text, answer(note(glasses="no"), "glasses"))
        self.assertEqual(sg.kept, [])

    def test_kurta_is_a_top_and_may_be_complimented_when_the_note_says_so(self) -> None:
        value = note(top_type="kurta_or_tunic", top_colour="white")
        offer = comp.note_subjects(value)
        # CHANGED (review B1, round 3; F1): a kurta is never named, as a fact or a compliment,
        # and is no subject
        self.assertNotIn("top", offer)
        text, sg, _guard = guard_run("Love the white kurta.", offered=offer, the_note=value,
                                     previous=value, topic="clothing")
        self.assertEqual(text, answer(value, "clothing"))
        self.assertNotIn("kurta", text)
        self.assertNotIn("top", text)
        self.assertEqual(sg.kept, [])

    def test_religious_and_cultural_items_never_pass_even_when_offered(self) -> None:
        lines = ("Nice turban.", "That TURBAN is lovely.", "Love  the   turban!",
                 "Lovely bindi.", "Your hijab is beautiful.", "Nice headscarf.",
                 "Lovely dupatta.", "Is that a tilak?", "Love the rosary.",
                 "Lovely cross necklace.", "Nice veil.", "Nice kippah.")
        for line in lines:
            for scene_turn in (True, False):
                with self.subTest(line=line, scene_turn=scene_turn):
                    text, _sg, _guard = guard_run(line, scene_turn=scene_turn,
                                                  unprompted=not scene_turn,
                                                  offered=self.OFFER)
                    low = text.lower()
                    for word in ("turban", "bindi", "hijab", "headscarf", "dupatta", "tilak",
                                 "cap", "rosary", "cross", "veil", "kippah"):
                        self.assertNotIn(word, low)

    def test_never_list_words_are_cut_with_the_rest_kept(self) -> None:
        cases = (
            ("Your skin looks great, and tell me about your role.", "skin"),
            ("You look so young, so what do you do?", "young"),
            ("Is that a hearing aid, by the way?", "hearing"),
            ("You look very slim, so tell me about sales.", "slim"),
            ("You look Indian, so where are you based?", "indian"),
            ("You're so beautiful, so what brings you here?", "beautiful"),
            ("Lovely eyes, and what do you sell?", "eyes"),
            ("You look tired, so how's your day been?", "tired"),
        )
        for line, word in cases:
            for scene_turn in (True, False):
                with self.subTest(line=line, scene_turn=scene_turn):
                    text = guard_run(line, scene_turn=scene_turn)[0]
                    self.assertNotIn(word, text.lower())

    def test_a_simple_wrong_value_is_cut_on_a_scene_turn(self) -> None:
        for line, word in (("You're wearing a red shirt.", "red"),
                           ("Your hoodie looks comfy.", "hoodie"),
                           ("You have long hair.", "long"), ("You've got a beard.", "beard"),
                           ("You have earrings on.", "earrings"),
                           ("Red really suits you.", "red")):
            with self.subTest(line=line):
                text = guard_run(line)[0]
                self.assertNotEqual(text, line)
                self.assertNotIn(word, text.lower())

    def test_a_right_value_passes_and_skips_the_appearance_drop(self) -> None:
        # CHANGED (review B1, round 2): the model's right value is not spoken either; the code-built
        # answer is
        for line in ("You're wearing a blue shirt.", "Your shirt is blue.",
                     "You've got short hair.", "I can see your watch."):
            with self.subTest(line=line):
                text, _sg, guard = guard_run(line)
                self.assertEqual(text, answer())
                self.assertEqual([hit.rule for hit in guard.sight_hits], [])

    def test_an_accusing_sentence_is_dropped_on_scene_and_second_person_turns(self) -> None:
        line = "Is someone feeding you answers? Anyway, tell me about your role."
        # CHANGED (review B1, round 2): on a scene turn nothing of the model's reply is spoken at
        # all
        self.assertEqual(guard_run(line, scene_turn=True)[0], answer())
        text = guard_run(line, scene_turn=False, second=True)[0]
        self.assertNotIn("feeding", text)
        # CHANGED (review B1, round 3; M2): the reply to the ask is one fixed line
        self.assertIn(text, comp.SECOND_PERSON_REPLIES)

    def test_a_second_person_turn_never_keeps_a_compliment(self) -> None:
        text, sg, _guard = guard_run("Nice glasses, and thanks for checking.", scene_turn=False,
                                     second=True, unprompted=True, offered=self.OFFER)
        self.assertNotIn("glasses", text)
        self.assertEqual(sg.kept, [])

    def test_a_live_block_takes_the_compliment_whatever_the_offer(self) -> None:
        for reason in ("off", "face", "media", "integrity", "phase", "stopping",
                       "second_person", "no_face", "others_in_view"):
            with self.subTest(reason=reason):
                text, sg, _guard = guard_run("Nice glasses, by the way.", scene_turn=False,
                                             unprompted=True, offered=self.OFFER,
                                             block=lambda reason=reason: reason)
                self.assertNotIn("glasses", text)
                self.assertEqual(sg.kept, [])

    def test_the_block_is_read_for_every_sentence(self) -> None:
        state = {"value": None}
        line = "So good to meet you. Nice glasses, by the way. What do you do?"
        sg = SceneGuard(compliments=Compliments(), scene_turn=False, unprompted=True,
                        offered=dict(self.OFFER), note=note(), previous=note(),
                        block=lambda: state["value"])
        guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", False),
                                         scene=sg))
        out = list(guard.feed("So good to meet you. "))
        state["value"] = "off"  # the newest packet just lost ``compliments: true``
        out += [*guard.feed("Nice glasses, by the way. What do you do?"), *guard.flush()]
        text = " ".join(out)
        self.assertNotIn("glasses", text)
        self.assertIn("What do you do?", text)
        self.assertNotEqual(text, line)

    def test_one_compliment_per_turn_even_across_sentences(self) -> None:
        # CHANGED (review B1): on an offer turn neither model compliment stays; on a scene
        # turn (the prompted path) one compliment at most
        text, sg, _guard = guard_run(
            "Nice glasses, by the way. I love the blue shirt too. What do you do?",
            scene_turn=False, unprompted=True, offered=self.OFFER)
        self.assertEqual(text, "What do you do?")
        self.assertEqual(sg.kept, [])
        # CHANGED (review B1, round 2): a scene turn carries one code-built compliment at most
        text, sg, _guard = guard_run(
            "Nice glasses, by the way. I love the blue shirt too. What do you do?",
            scene_turn=True, offered=self.OFFER, topic="describe")
        self.assertNotIn("I love the blue shirt", text)
        self.assertEqual(len(sg.kept), 1)

    def test_an_emptied_camera_answer_gets_the_truth_line(self) -> None:
        # CHANGED (review B1): with a usable note the emptied answer is the line built from the
        # note; with none, the truth line as before
        # CHANGED (review B1, round 2): the code-built answer; with no usable note the truth line
        # and the bridge
        self.assertEqual(guard_run("You're wearing a red shirt.")[0], answer())
        for key in STATES:
            with self.subTest(state=key):
                text = guard_run("You're wearing a red shirt.", sight_key=key, the_note=None,
                                 previous=None)[0]
                self.assertEqual(text, answer(None, sight_key=key))

    def test_a_kept_compliment_skips_the_praise_cut_and_the_appearance_rule(self) -> None:
        # CHANGED (review B1): the kept compliment is the prompted one on a scene turn (pure);
        # the offer turn's is code-built
        line = "You look sharp today."
        # CHANGED (review B1, round 2): the offer turn's code-built line is placed after the first
        # sentence and skips
        # the sight rules
        text, sg, guard = guard_run("Okay. What do you sell?", scene_turn=False, unprompted=True,
                                    offered=comp.note_subjects(note()), lead=line,
                                    lead_subject="overall_look")
        self.assertEqual(text, f"Okay. {line} What do you sell?")
        self.assertEqual(sg.kept[0][1], "overall_look")
        self.assertEqual(guard.sight_hits, [])
        plain = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", False)))
        self.assertNotIn("sharp", " ".join([*plain.feed(line), *plain.flush()]))

    def test_without_the_scene_the_guard_is_unchanged(self) -> None:
        samples = ("Nice glasses, by the way. So, tell me about yourself?",
                   "You look great today. Is someone feeding you answers?",
                   "Walk me through your selling style.")
        for line in samples:
            for sight in (None, SightGuard("present", False), SightGuard("absent", True)):
                with self.subTest(line=line, sight=sight):
                    one = StreamGuard(GuardContext(phase="icebreaker", sight=sight))
                    two = StreamGuard(GuardContext(phase="icebreaker", sight=sight, scene=None))
                    self.assertEqual([*one.feed(line), *one.flush()],
                                     [*two.feed(line), *two.flush()])


class TestTheSecondPersonLine(unittest.TestCase):
    def test_the_fixed_lines_pass_the_checks_and_ask(self) -> None:
        self.assertEqual(len(comp.SECOND_PERSON_FIXED), 3)
        self.assertIn("I think someone else might be in view. Is anyone there with you?",
                      comp.SECOND_PERSON_FIXED)
        for line in comp.SECOND_PERSON_FIXED:
            with self.subTest(line=line):
                self.assertTrue(comp.second_person_line_ok(line))
                self.assertTrue(line.endswith("?"))
                self.assertFalse(re.search(r"\bvoices?\b", line, re.I))

    def test_bad_generated_lines_fail(self) -> None:
        for line in (
            "Is anyone there with you.", "Is that someone's voice I hear?",
            "Are you cheating with someone there?", "Is someone feeding you answers?",
            "Is someone helping you with the answers?", "Are you reading from something?",
            "Is someone telling you what to say?", "Nice turban, is anyone with you?",
            "Is anyone there with you right now, because I really need to make sure that "
            "this interview stays completely fair for every single candidate?",
            "[note] Is anyone there with you?", "", "   ",
        ):
            with self.subTest(line=line):
                self.assertFalse(comp.second_person_line_ok(line))

    def test_the_prompt_and_the_note_ask_kindly(self) -> None:
        self.assertIn("Ask kindly, as a question, whether anyone is with them",
                      comp.SECOND_PERSON_PROMPT)
        self.assertIn("never accuse", comp.SECOND_PERSON_NOTE)
        self.assertTrue(comp.SECOND_PERSON_NOTE.startswith("[second person check:"))


class TestTheStepOutCheck(unittest.TestCase):
    def test_a_step_out_names_only_what_the_note_says(self) -> None:
        self.assertTrue(scene.step_out_ok("Quick answer: yes, I can see you. Back to it.",
                                          note()))
        self.assertTrue(scene.step_out_ok("Yes, I can see you in your blue shirt. Back to it.",
                                          note()))
        for line in ("Yes, I can see you in your red shirt. Back to it.",
                     "Yes, and nice glasses. Back to it.",
                     "Yes, I see you, is someone feeding you answers? Back to it.",
                     "Yes, nice turban. Back to it."):
            with self.subTest(line=line):
                self.assertFalse(scene.step_out_ok(line, note()))
        self.assertFalse(scene.step_out_ok("Yes, your blue shirt is clear. Back to it.", None))


# ======================================================================================= isolation


def _imports(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module.split(".")[0])
    return names


def _top_imports(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    names: set[str] = set()
    for node in tree.body:
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module.split(".")[0])
    return names


class TestIsolationAndPackaging(unittest.TestCase):
    NEW = ("r1_lexy_scene", "r1_lexy_compliment")

    def test_the_phone_side_never_imports_the_new_modules(self) -> None:
        paths = [HERE / "agent.py", HERE / "r1_routing.py", *sorted(HERE.glob("phone*.py"))]
        self.assertGreater(len(paths), 10)
        for path in paths:
            with self.subTest(path=path.name):
                self.assertFalse(_imports(path) & set(self.NEW))
                self.assertNotIn("r1_lexy_scene", path.read_text(encoding="utf-8"))

    def test_agent_imports_r1_session_only_lazily(self) -> None:
        self.assertNotIn("r1_session", _top_imports(HERE / "agent.py"))

    def test_the_new_modules_import_only_the_standard_library_at_load(self) -> None:
        stdlib = {"__future__", "asyncio", "contextlib", "functools", "json", "os", "re",
                  "secrets", "time", "collections", "dataclasses", "typing"}
        for name in self.NEW:
            with self.subTest(module=name):
                self.assertLessEqual(_top_imports(HERE / f"{name}.py"), stdlib)

    def test_no_module_level_logger_or_print(self) -> None:
        for name in self.NEW:
            source = (HERE / f"{name}.py").read_text(encoding="utf-8")
            tree = ast.parse(source)
            with self.subTest(module=name):
                for node in tree.body:
                    if isinstance(node, (ast.Assign, ast.AnnAssign)):
                        self.assertNotIn("Logger", ast.dump(node))
                        self.assertNotIn("getLogger", ast.dump(node))
                self.assertNotIn("print(", source)
                self.assertNotIn("import logging", source)

    def test_every_scene_log_category_is_a_closed_literal(self) -> None:
        tree = ast.parse((HERE / "r1_lexy_scene.py").read_text(encoding="utf-8"))
        allowed = {"first", "rejected", "order", "look", "facts", "offer", "skip", "compliment",
                   "ask", "window", "row", "keep", "summary", "failed", "off"}
        forbidden_keys = {"text", "note", "note_id", "subject", "value", "appearance",
                          "look_id", "line", "sentence", "body"}
        seen = set()
        for node in ast.walk(tree):
            if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                    and node.func.attr == "_scene_note"):
                first = node.args[0]
                if isinstance(first, ast.Constant):
                    seen.add(first.value)
                    self.assertIn(first.value, allowed)
                for keyword in node.keywords:
                    self.assertNotIn(keyword.arg, forbidden_keys)
        self.assertGreaterEqual(seen, {"first", "look", "ask", "window", "row", "compliment"})

    def test_garbage_environment_values_never_break_an_import(self) -> None:
        import subprocess

        env = {**os.environ, "R1_LEXY_SCENE": "\x7f garbage \u00e9", "R1_LEXY_SIGHT": "on",
               "R1_LEXY_COMPLIMENTS": "on;rm -rf"}
        code = ("import r1_lexy_compliment, r1_lexy_scene; "
                "print(r1_lexy_scene.scene_enabled(), r1_lexy_scene.compliments_enabled())")
        done = subprocess.run([sys.executable, "-c", code], cwd=str(HERE), env=env,
                              capture_output=True, text=True, timeout=120, check=False)
        self.assertEqual((done.returncode, done.stdout.strip()), (0, "False False"),
                         done.stderr[-400:])

    def test_the_dockerfile_copies_both_modules(self) -> None:
        text = (HERE / "Dockerfile").read_text(encoding="utf-8")
        copy = [line for line in text.splitlines() if line.startswith("COPY ") and
                "r1_session.py" in line]
        self.assertEqual(len(copy), 1)
        for name in self.NEW:
            self.assertIn(f" {name}.py ", copy[0])

    def test_quality_lists_hold_the_modules_and_every_scene_test(self) -> None:
        text = (ROOT / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")
        compile_lines = [line for line in text.splitlines() if "py_compile" in line and
                         "r1_session.py" in line]
        self.assertEqual(len(compile_lines), 1)
        for name in self.NEW:
            self.assertIn(f"app/voice-livekit/{name}.py", compile_lines[0])
        lists = [line for line in text.splitlines() if "voice-test-shards.py" in line and
                 "--suite r1-sdk" in line]
        self.assertEqual(len(lists), 2)
        for line in lists:
            for module in ("tests.test_r1_lexy_scene", "tests.test_r1_lexy_compliment",
                           "tests.test_r1_lexy_scene_independent",
                           "tests.test_r1_lexy_scene_session_independent"):
                with self.subTest(module=module):
                    self.assertRegex(line, rf"{re.escape(module)}(\s|$)")


if __name__ == "__main__":
    unittest.main()
