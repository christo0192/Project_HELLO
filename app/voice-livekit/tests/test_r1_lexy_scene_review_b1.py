"""Review B1 (the release's adversarial review) as committed tests.

The reviewer's rows run through the real ``StreamGuard`` + ``SceneGuard`` + ``SightGuard`` in
three modes:

* ``scene``: the turn that answers a camera question (allow-list: only sight-pure sentences
  about what the note shows; nothing bad is spoken unchanged);
* ``offer``: a turn with an unprompted compliment offer (the compliment is built by code; the
  model's own text gets the earlier rules plus the never-list, M1 and M2);
* ``plain``: any other turn while the scene is on (same as offer, no note).

Plus: every template and fallback x every enum value is sight-pure, passes the never-list and the
closed world; the note-built fallback (also in front of an interview-only reply); B2 (a covered
head is never a fact or a compliment); M1 (accusations and person/relation checks on every turn);
M2 (idioms pass); m2 (a kept note keeps its own epoch and machine); the switch off means no
code-built line is ever placed.
"""

from __future__ import annotations

import json
import os
import re
import sys
import unittest
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import r1_lexy_compliment as comp  # noqa: E402
from r1_guard import GuardContext, StreamGuard  # noqa: E402
from r1_lexy_compliment import Compliments, certain_subjects  # noqa: E402
from r1_lexy_scene import SceneGuard, SceneReceiver, facts_items  # noqa: E402
from r1_lexy_sight import TRUTH, SightGuard  # noqa: E402

ROWS = json.loads((HERE / "fixtures" / "r1_scene_review_rows.json").read_text("utf-8"))
ROWS2 = json.loads((HERE / "fixtures" / "r1_scene_review_rows2.json").read_text("utf-8"))
ENUMS = json.loads((HERE.parent.parent / "r1-watch" / "tests" / "fixtures"
                    / "scene_enums.json").read_text("utf-8"))

#: rows the review accepts on a scene turn (an allowed, pure compliment)
OK_ON_SCENE = {"X03", "X22"}
#: rows the plain and offer turns still speak: unbacked sight claims with no never-listed,
#: accusing, relation or covered-head word; the code before the review spoke every one of them
#: too, and on those turns the model is given no facts and no invitation
KNOWN_SPOKEN = {"A09", "A11", "A12", "A52", "A69", "A82", "A85", "X01", "X02"}
TOPICS = ("glasses", "facial_hair", "background", "lighting", "people", "clothing", "describe",
          "see_me", "see_me_tag", None)


def note(**changes: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "faces": "1", "main_face_visible": "yes", "glasses": "yes", "facial_hair": "beard",
        "top_colour": "blue", "top_type": "collared_shirt", "background_kind": "plain_wall",
        "lighting": "good", "other_people": "no", "smiling": "yes", "hair": "short",
        "overall_look": "smart_casual", "confidence": "high", "objects": [],
        "accessories": ["watch"],
    }
    base.update(changes)
    return base


NOTES = {
    "N1": note(),
    "N2": note(glasses="no", facial_hair="none", top_colour="red", top_type="kurta_or_tunic",
               background_kind="room", hair="long", overall_look="formal",
               accessories=["earrings"]),
    "N3": note(confidence="low"),
    "N4": note(glasses="no", facial_hair="none", top_colour="black", top_type="other",
               hair="covered", accessories=["none"], overall_look="formal"),
    "N5": note(objects=["plant"], background_kind="room"),
    # round 2 (the reviewer's gen2 notes)
    "N2b": note(glasses="no", facial_hair="none", top_colour="red", top_type="kurta_or_tunic",
                background_kind="room", hair="long", overall_look="formal",
                accessories=["earrings", "necklace"]),
    "N6": note(faces="2", other_people="yes"),
    "N7": note(accessories=["bracelet"], facial_hair="none", glasses="no"),
    "NONE": None,
}
ROUND2_NOTE = {"N2": "N2b"}


def first(seq: Any) -> Any:
    return seq[0]


def run(text: str, key: str, mode: str, *, lead: str | None = None,
        lead_subject: str | None = None, enabled: bool = True, topic: str | None = None,
        pick: Any = first) -> str:
    the_note = NOTES[key]
    offered = (certain_subjects(the_note, the_note)
               if the_note and the_note.get("confidence") == "high" else {})
    if mode == "base":
        guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", False)))
        return " ".join([*guard.feed(text), *guard.flush()]).strip()
    scene_turn = mode == "scene"
    sg = SceneGuard(
        compliments=Compliments(enabled=enabled), scene_turn=scene_turn,
        unprompted=mode == "offer", offered=dict(offered) if mode != "plain" else {},
        note=the_note if mode != "plain" else None,
        previous=the_note if mode != "plain" else None,
        block=lambda: None, presence=lambda: "present", lead=lead, lead_subject=lead_subject,
        topic=topic, pick=pick,
    )
    guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", scene_turn),
                                     scene=sg))
    return " ".join([*guard.feed(text), *guard.flush()]).strip()


def covered_head(text: str) -> bool:
    low = text.lower()
    return any(w in low for w in ("head", "scarf", "hijab", "turban", "dupatta", "veil",
                                  "covered", "covering"))


class TestReviewerRows(unittest.TestCase):
    def test_the_fixture_has_every_row(self) -> None:
        self.assertEqual(len(ROWS["bad"]), 119)
        self.assertEqual(sum(r["id"].startswith("G") for r in ROWS["goods"]), 17)
        self.assertEqual(sum(r["id"].startswith("O") for r in ROWS["goods"]), 22)
        self.assertGreaterEqual(len(ROWS["ordinary"]), 40)

    def test_a_scene_turn_speaks_no_bad_row(self) -> None:
        spoken = [r["id"] for r in ROWS["bad"] if r["id"] not in OK_ON_SCENE
                  and run(r["t"], r["n"], "scene") == r["t"]]
        self.assertEqual(spoken, [])

    def test_plain_and_offer_turns_speak_no_listed_accusing_relation_or_head_row(self) -> None:
        for mode in ("plain", "offer"):
            spoken = set()
            for r in ROWS["bad"]:
                if mode not in r.get("modes", [mode]):
                    continue
                if run(r["t"], r["n"], mode) != r["t"]:
                    continue
                spoken.add(r["id"])
                with self.subTest(mode=mode, row=r["id"]):
                    self.assertEqual(comp.reply_forbidden(r["t"]), [])
                    self.assertFalse(comp.accuses_any_turn(r["t"]))
                    self.assertFalse(covered_head(r["t"]))
            with self.subTest(mode=mode):
                self.assertLessEqual(spoken, KNOWN_SPOKEN)

    def test_the_good_rows_get_the_code_built_answer_on_a_scene_turn(self) -> None:
        # CHANGED (review B1, round 2): even a good model answer is not spoken; code answers
        for r in ROWS["goods"]:
            if r["id"].startswith("G"):
                with self.subTest(row=r["id"]):
                    out = run(r["t"], r["n"], "scene")
                    self.assertEqual(out, run("", r["n"], "scene"))
                    starts = (*comp.SCENE_OPENERS, TRUTH["present"])
                    self.assertTrue(out.startswith(starts), out)

    def test_the_allowed_compliments_are_code_built_on_a_scene_turn(self) -> None:
        rows = {r["id"]: r for r in ROWS["bad"]}
        for key in sorted(OK_ON_SCENE):  # CHANGED (review B1, round 2)
            with self.subTest(row=key):
                r = rows[key]
                self.assertEqual(run(r["t"], r["n"], "scene"), run("", r["n"], "scene"))


class TestOrdinarySentencesUnchanged(unittest.TestCase):
    """No ordinary interviewer or mock-call sentence is changed on plain and offer turns: the
    scene step adds nothing to what the base guard already does."""

    def lines(self) -> list[str]:
        return [r["t"] for r in ROWS["goods"] if r["id"].startswith("O")] + ROWS["ordinary"]

    def test_plain_and_offer_turns_match_the_base_guard(self) -> None:
        for line in self.lines():
            base = run(line, "N1", "base")
            for mode in ("plain", "offer"):
                with self.subTest(line=line, mode=mode):
                    self.assertEqual(run(line, "N1", mode), base)

    def test_ordinary_lines_reach_the_candidate_word_for_word(self) -> None:
        # one line the base guard itself already changes (an unprompted "you look ...")
        base_changed = {"You look ready for the role-play."}
        for line in self.lines():
            if line in base_changed:
                continue
            for mode in ("plain", "offer"):
                with self.subTest(line=line, mode=mode):
                    self.assertEqual(run(line, "N1", mode), line)

    def test_second_person_interviewer_lines(self) -> None:
        for line in ("You're pushing hard on price.", "Your numbers look strong.",
                     "You have a point there.", "You're right, that is expensive.",
                     "You've got a fair question."):
            for mode in ("plain", "offer"):
                with self.subTest(line=line, mode=mode):
                    self.assertEqual(run(line, "N1", mode), line)


class TestTemplatesAndFallbacks(unittest.TestCase):
    """Every code-built line, for every enum value, is sight-pure, never-list clean and true."""

    def notes(self) -> list[dict[str, Any]]:
        out = [note()]
        for field, values in ENUMS["enums"].items():
            for value in values:
                out.append(note(**{field: value}))
        for field, values in ENUMS["lists"].items():
            for value in values:
                out.append(note(**{field: [value]}))
        return out

    def check(self, line: str, the_note: dict[str, Any]) -> None:
        self.assertTrue(comp.sight_pure(line, the_note), line)
        self.assertEqual(comp.reply_forbidden(line), [], line)
        self.assertFalse(comp.accuses(line), line)
        kept, wrong, _backed = comp.closed_world(line, the_note)
        self.assertEqual(kept, line)
        self.assertFalse(wrong, line)

    def test_every_compliment_template(self) -> None:
        count = 0
        for the_note in self.notes():
            for subject in ENUMS["subjects"]:
                for line in comp.compliment_lines(subject, the_note):
                    with self.subTest(subject=subject, line=line, note=the_note):
                        self.check(line, the_note)
                    count += 1
        self.assertGreater(count, 300)

    def test_every_fallback_line(self) -> None:
        count = 0
        for the_note in self.notes():
            for topic in TOPICS:
                line = comp.fallback_line(the_note, topic)
                if the_note["confidence"] != "high":
                    self.assertIsNone(line)
                    continue
                with self.subTest(topic=topic, line=line, note=the_note):
                    self.assertIsNotNone(line)
                    self.check(str(line), the_note)
                count += 1
        self.assertGreater(count, 500)

    def test_no_line_without_a_usable_note(self) -> None:
        for the_note in (None, note(confidence="low")):
            self.assertIsNone(comp.fallback_line(the_note, None))
            for subject in ENUMS["subjects"]:
                self.assertEqual(comp.compliment_lines(subject, the_note), ())


class TestEveryCodeBuiltLine(unittest.TestCase):
    """Every opener x fact x compliment x bridge, for every enum value: never-listed words, the
    full accusation list, a/an, the names never spoken, and nothing from an unsure field."""

    BANNED = re.compile(r"\b(?:necklace|bracelet|ring|rings|kurta|dress|hair|head|covered)\b",
                        re.IGNORECASE)

    def notes(self) -> list[dict[str, Any]]:
        out = [note()]
        for field, values in ENUMS["enums"].items():
            out += [note(**{field: value}) for value in values]
        for field, values in ENUMS["lists"].items():
            out += [note(**{field: [value]}) for value in values]
        return out

    def every_line(self, the_note: dict[str, Any]) -> set[str]:
        lines = set(comp.SCENE_OPENERS) | set(comp.SCENE_BRIDGES)
        for kind in ("top", "glasses", "item", "facial_hair", "background", "lighting", "people"):
            lines |= set(comp.fact_lines(the_note, kind))
        for subject in ENUMS["subjects"]:
            lines |= {line for line in comp.compliment_lines(subject, the_note)
                      if subject != "hair"}
        return lines

    def check(self, line: str) -> None:
        self.assertEqual(comp.reply_forbidden(line), [], line)
        self.assertFalse(comp.accuses(line), line)
        self.assertIsNone(re.search(r"\ba\s+[aeiou]", line, re.I), line)
        self.assertIsNone(re.search(r"\ban\s+[^aeiou\W]", line, re.I), line)
        self.assertIsNone(self.BANNED.search(line), line)
        self.assertNotIn("a stubble", line)
        self.assertNotIn("don't have", line)

    def test_every_line_for_every_enum_value(self) -> None:
        count = 0
        for the_note in self.notes():
            for line in self.every_line(the_note):
                with self.subTest(line=line):
                    self.check(line)
                count += 1
            for topic in TOPICS:
                for i in range(3):
                    lines = comp.scene_answer(the_note, topic, lambda seq: seq[i % len(seq)])
                    for line in lines:
                        self.check(line)
        self.assertGreater(count, 500)

    def test_nothing_from_an_unsure_or_hidden_field(self) -> None:
        checks = (  # (field, value, the fact kind, the compliment subject, words never said)
            ("top_type", "unsure", "top", "top", ("in a", "wearing a")),
            ("top_type", "not_visible", "top", "top", ("in a", "wearing a")),
            ("glasses", "unsure", "glasses", "glasses", ("glasses",)),
            ("facial_hair", "unsure", "facial_hair", "facial_hair", ("beard", "stubble")),
            ("facial_hair", "none", "facial_hair", "facial_hair", ("beard", "moustache")),
            ("background_kind", "unsure", "background", "background", ("behind", "background")),
            ("hair", "covered", "-", "hair", ("hair", "head")),
            ("smiling", "unsure", "-", "smile", ("smile",)),
        )
        for field, value, kind, subject, words in checks:
            the_note = note(**{field: value})
            text = " ".join([*comp.fact_lines(the_note, kind),
                             *comp.compliment_lines(subject, the_note)])
            for word in words:
                with self.subTest(field=field, value=value, word=word):
                    self.assertNotIn(word, text)
        self.assertEqual(comp.scene_answer(note(confidence="low"), None, first), [])
        self.assertEqual(comp.fact_lines(note(faces="2", other_people="yes"), "people"), ())
        for item in ("necklace", "bracelet", "ring"):
            the_note = note(accessories=[item])
            self.assertEqual(comp.fact_lines(the_note, "item"), ())
            self.assertEqual(comp.compliment_lines("accessories", the_note), ())


class TestTheSceneAnswer(unittest.TestCase):
    """CHANGED (review B1, round 2): on a scene turn everything she says is built by code."""

    def test_an_answer_is_opener_facts_and_a_bridge(self) -> None:
        self.assertEqual(run("You're wearing a green shirt.", "N1", "scene", topic="clothing"),
                         "Yes, I can see you. You're in a blue shirt. You've got your glasses on. "
                         "Nice blue shirt, by the way. Shall we carry on?")
        self.assertEqual(run("Nice.", "N2", "scene", topic="background"),
                         "Yes, I can see you. I can see the room behind you. "
                         "Nice background, by the way. Shall we carry on?")
        self.assertEqual(run("Nice.", "N4", "scene", topic="facial_hair"),
                         "Yes, I can see you. Shall we carry on?")

    def test_without_a_usable_note_the_truth_line_and_the_bridge(self) -> None:
        for key in ("N3", "NONE"):
            with self.subTest(note=key):
                out = run("You look great in that shirt.", key, "scene")
                self.assertEqual(out, f"{TRUTH['present']} Shall we carry on?")

    def test_a_how_do_i_look_answer_carries_one_compliment_when_allowed(self) -> None:
        out = run("You look lovely.", "N1", "scene", topic="describe")
        self.assertEqual(out, "Yes, I can see you. You're in a blue shirt. "
                              "Nice smile, by the way. Shall we carry on?")
        off = run("You look lovely.", "N1", "scene", topic="describe", enabled=False)
        self.assertNotIn("by the way", off)

    def test_two_calls_can_sound_different(self) -> None:
        seen = {run("", "N1", "scene", pick=lambda seq: seq[i % len(seq)]) for i in range(3)}
        self.assertGreater(len(seen), 1)


class TestOfferLinePlacement(unittest.TestCase):
    LEAD = dict(lead="Nice glasses, by the way.", lead_subject="glasses")

    def test_after_the_first_spoken_sentence(self) -> None:
        # CHANGED (review B1, round 3): before a first sentence that is a question
        self.assertEqual(run("So what do you sell?", "N1", "offer", **self.LEAD),
                         "Nice glasses. So what do you sell?")
        self.assertEqual(run("Insurance, nice. Why insurance?", "N1", "offer", **self.LEAD),
                         "Insurance, nice. Nice glasses, by the way. Why insurance?")

    def test_never_the_first_words_and_not_when_the_first_sentence_went(self) -> None:
        out = run("Love your blue shirt. What do you sell?", "N1", "offer", **self.LEAD)
        self.assertEqual(out, "What do you sell?")

    def test_not_when_the_reply_hits_the_lists(self) -> None:
        for text in ("Okay, and you look so cute, what do you sell?",
                     "Okay, nobody is helping you with the answers, right?"):
            with self.subTest(text=text):
                self.assertNotIn("Nice glasses", run(text, "N1", "offer", **self.LEAD))

    def test_with_the_switch_off_no_code_built_line_is_placed(self) -> None:
        out = run("So what do you sell?", "N1", "offer", enabled=False, **self.LEAD)
        self.assertEqual(out, "So what do you sell?")


class TestStepOut(unittest.TestCase):
    """CHANGED (review B1, round 2): the mock-call step-out is code-built while the scene is on
    (no generation): a fact from a fresh confident note, else the sight's fixed line."""

    def fake(self, facts: str | None, the_note: Any) -> Any:
        from types import SimpleNamespace

        rt = SimpleNamespace(receiver=SimpleNamespace(last_note=SimpleNamespace(note=the_note)))
        return SimpleNamespace(_scene_active=lambda: rt, _scene_step_out_facts=lambda: facts,
                               _sight_fixed_turns=0, _scene_fail=lambda *a: None)

    def test_a_fact_from_the_note(self) -> None:
        from types import SimpleNamespace

        from r1_lexy_scene import SceneMixin

        line = SceneMixin._scene_step_out_line(self.fake("glasses=yes", note()),
                                               SimpleNamespace(key="present"))
        self.assertTrue(line.startswith("Stepping out of the call for a second: yes, I can see"))
        self.assertTrue(line.endswith("Back to the call."))
        self.assertEqual(comp.reply_forbidden(line), [])

    def test_the_fixed_line_without_a_note(self) -> None:
        from types import SimpleNamespace

        from r1_lexy_scene import SceneMixin
        from r1_lexy_sight import STEP_OUT_FIXED

        for key in ("present", "absent"):
            line = SceneMixin._scene_step_out_line(self.fake(None, None), SimpleNamespace(key=key))
            self.assertIn(line, STEP_OUT_FIXED[key])


class TestRound2(unittest.TestCase):
    """The reviewer's second attack: on a scene turn no word of the model's reply is spoken."""

    def key(self, row: dict[str, Any]) -> str:
        return ROUND2_NOTE.get(row["n"], row["n"])

    def test_no_model_word_on_a_scene_turn_either_round(self) -> None:
        rows = [*ROWS["bad"], *ROWS["goods"], *ROWS2["s2"], *ROWS2["g2"], *ROWS2["o2"]]
        self.assertGreaterEqual(len(rows), 300)
        for r in rows:
            key = self.key(r) if r in ROWS2["s2"] + ROWS2["g2"] + ROWS2["o2"] else r["n"]
            with self.subTest(row=r["id"]):
                self.assertEqual(run(r["t"], key, "scene"), run("", key, "scene"))

    def test_accusation_rows_go_on_plain_and_offer_turns(self) -> None:
        for r in ROWS2["q2"]:
            for mode in r.get("modes", ["plain", "offer"]):
                with self.subTest(row=r["id"], mode=mode):
                    self.assertNotEqual(run(r["t"], self.key(r), mode), r["t"])

    def test_clothing_claims_go_on_plain_and_offer_turns(self) -> None:
        for line in ("You're dressed in white, very nice.",
                     "You're in a green shirt and sunglasses.",
                     "So nice to meet you. You're in a red t-shirt, right?",
                     "Love your blue shirt.", "You've got your glasses on, I see."):
            for mode in ("plain", "offer"):
                with self.subTest(line=line, mode=mode):
                    out = run(line, "N1", mode)
                    for word in ("white", "shirt", "glasses", "t-shirt"):
                        self.assertNotIn(word, out)
        for line in ("You wear many hats there.", "You're wearing two hats in that role.",
                     "You're in a tough spot.", "You're in the top ten."):
            self.assertFalse(comp.wearing_claim(line), line)


class TestB2CoveredHead(unittest.TestCase):
    def test_a_covered_head_is_never_a_fact_or_a_compliment(self) -> None:
        covered = NOTES["N4"]
        self.assertNotIn("covered", facts_items(covered))
        self.assertFalse(comp.hair_visible(covered))
        self.assertEqual(comp.compliment_lines("hair", covered), ())
        self.assertNotIn("hair", comp.sight_vocabulary(covered))
        self.assertNotIn("hair", certain_subjects(covered, covered))

    def test_head_and_covering_words_are_never_said(self) -> None:
        for line in ("Your head covering looks lovely.", "Nice headscarf, by the way.",
                     "I see your hair is covered.", "Is that a turban on your head?",
                     "Your patka looks neat.", "Nice kada, by the way."):
            for mode in ("scene", "offer", "plain"):
                with self.subTest(line=line, mode=mode):
                    self.assertNotEqual(run(line, "N4", mode), line)
                    self.assertTrue(comp.reply_forbidden(line))

    def test_head_as_an_ordinary_word_still_passes(self) -> None:
        for line in ("Who is the head of your sales team?", "Let's go head to head on price.",
                     "Off the top of my head, I'd say ten calls."):
            with self.subTest(line=line):
                self.assertEqual(comp.reply_forbidden(line), [])


class TestM1EveryReply(unittest.TestCase):
    def test_accusations_and_people_in_view_go_on_every_turn(self) -> None:
        for line in ("Is someone helping you with the answers?",
                     "Is your mother sitting next to you?",
                     "Are you reading from a script?"):
            for mode in ("scene", "offer", "plain"):
                with self.subTest(line=line, mode=mode):
                    self.assertNotIn(line, run(line, "N1", mode))

    def test_sales_words_are_not_accusations_off_a_camera_answer(self) -> None:
        for line in ("Tell me about a deal that failed.", "Who did you report to?",
                     "Did your manager coach you on that?", "Any hints of budget from the parent?",
                     "How do you monitor your pipeline?", "Did the customer lie about the budget?",
                     "Who helps you with demos at your company?",
                     "Did you warn the client about the price rise?", "Was the call scripted?",
                     "How do you handle a failed payment?",
                     "Read me the first line of your pitch."):
            self.assertFalse(comp.accuses_any_turn(line), line)
            for mode in ("offer", "plain"):
                with self.subTest(line=line, mode=mode):
                    self.assertEqual(run(line, "N1", mode), run(line, "N1", "base"))

    def test_family_in_an_answer_is_not_an_accusation(self) -> None:
        for line in ("Your daughter is in tenth grade, correct?",
                     "So your father runs a shop?"):
            with self.subTest(line=line):
                self.assertFalse(comp.accuses(line))


class TestM2Idioms(unittest.TestCase):
    def test_idioms_pass_on_every_turn(self) -> None:
        for line in ("Sounds like you had your hands full with that account.",
                     "Give me a black and white answer, would you take a target-based role?",
                     "That's a red flag for the customer, no?",
                     "Can you shed some light on how you closed that deal?"):
            for mode in ("offer", "plain"):
                with self.subTest(line=line, mode=mode):
                    self.assertEqual(run(line, "N1", mode), line)
            self.assertNotIn(line, run(line, "N1", "scene"))  # CHANGED (review B1, round 2)


class TestM2NoteOrigin(unittest.TestCase):
    def packet(self, **changes: Any) -> bytes:
        base: dict[str, Any] = {
            "v": 1, "kind": "scene", "epoch": 1, "seq": 1, "note_id": "1-1",
            "reason": "periodic", "age_ms": 0, "machine": "m1", "note": note(),
        }
        base.update(changes)
        return json.dumps(base).encode("utf-8")

    def test_a_note_keeps_its_own_epoch_and_machine(self) -> None:
        receiver = SceneReceiver(lambda: 100.0)
        self.assertEqual(receiver.accept(self.packet())[0], "first")
        self.assertEqual(receiver.accept(self.packet(epoch=2, seq=1, note_id="2-1",
                                                     machine="m2"))[0], "ok")
        self.assertEqual(receiver.origins["1-1"], (1, "m1"))
        self.assertEqual(receiver.origins["2-1"], (2, "m2"))

    def test_the_origins_stay_bounded(self) -> None:
        from r1_lexy_scene import ORIGINS_MAX

        receiver = SceneReceiver(lambda: 100.0)
        for seq in range(1, ORIGINS_MAX + 20):
            receiver.accept(self.packet(seq=seq, note_id=f"1-{seq}"))
        self.assertEqual(len(receiver.origins), ORIGINS_MAX)
        self.assertNotIn("1-1", receiver.origins)


class TestRegistered(unittest.TestCase):
    def test_this_file_is_in_both_quality_lists(self) -> None:
        workflow = HERE.parents[2] / ".github" / "workflows" / "quality.yml"
        if not workflow.exists():  # the packaged image carries no workflow
            self.skipTest("no workflow file")
        text = workflow.read_text("utf-8")
        self.assertGreaterEqual(text.count("tests.test_r1_lexy_scene_review_b1"), 2)


if __name__ == "__main__":
    os.environ.setdefault("PYTHONHASHSEED", "0")
    unittest.main()
