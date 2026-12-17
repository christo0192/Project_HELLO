"""Review B1, third pass, as committed tests.

* F1: a top is named (fact or compliment) only for a shirt, t-shirt or jacket in a certain colour,
  never for any other type (kurta, saree, dress, sweater, other) and never with a covered head.
* F2: nothing about the person is said unless the note has one face and the main face visible;
  then at most a background or lighting fact.
* F3: a scene turn whose guard could not be built speaks the sight truth line only.
* M1: the step-out is the sight's fixed line when the scene's builder throws; the generated
  step-out gets no scene facts.
* M2: the reply to the second-person ask is one fixed line; none of the model's text is spoken.
* Point 6: her own clothes ("I'm wearing ...") and "here" alone are no claim or pointer.
* Point 7: dim or backlit light opens plainly; the offer line goes before a first sentence that
  is a question, once.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import r1_lexy_compliment as comp  # noqa: E402
from r1_guard import GuardContext, StreamGuard  # noqa: E402
from r1_lexy_compliment import Compliments  # noqa: E402
from r1_lexy_scene import SceneGuard, SceneMixin, _ReplyScene, closed_guard_for  # noqa: E402
from r1_lexy_sight import (  # noqa: E402
    STEP_OUT_FIXED, TRUTH, SightGuard, SightMixin, SightState,
)
from tests.test_r1_lexy_scene_review_b1 import NOTES, first, note, run  # noqa: E402

ROWS3 = json.loads((HERE / "fixtures" / "r1_scene_review_rows3.json").read_text("utf-8"))
TOPICS = ("glasses", "facial_hair", "background", "lighting", "people", "clothing", "describe",
          "see_me", "see_me_tag", None)
TOP_WORDS = re.compile(r"\b(?:top|shirt|t-shirt|jacket|kurta|saree|sari|dress|sweater|hoodie|"
                       r"you're in)\b", re.IGNORECASE)
PERSON_SUBJECTS = ("glasses", "top", "smile", "hair", "facial_hair", "accessories",
                   "overall_look")
PLACE_LINES = {line for lines in (*comp._BG_LINES.values(), *comp._LIGHT_LINES.values())
               for line in lines}


def picks() -> list[Any]:
    """Every phrasing index (0..2), so each test covers every template choice."""
    return [lambda seq, i=i: seq[i % len(seq)] for i in range(3)]


def scene_text(the_note: dict[str, Any] | None, topic: str | None, pick: Any,
               offered: dict[str, str] | None = None) -> str:
    sg = SceneGuard(compliments=Compliments(), scene_turn=True,
                    offered=dict(offered if offered is not None else {}), note=the_note,
                    previous=the_note, topic=topic, pick=pick)
    guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", True),
                                     scene=sg))
    return " ".join([*guard.feed("You look lovely in that outfit."), *guard.flush()]).strip()


# ======================================================================================== F1

F1_NOTES = {
    "covered_other_black": note(hair="covered", top_type="other", top_colour="black"),
    "covered_blue_shirt": note(hair="covered", top_type="collared_shirt", top_colour="blue"),
    "saree": note(top_type="dress_or_top", top_colour="red", hair="long"),
    "kurta": note(top_type="kurta_or_tunic", top_colour="white"),
    "sweater": note(top_type="sweater_or_hoodie", top_colour="grey"),
    "shirt_colour_unsure": note(top_colour="unsure"),
    "shirt_multicoloured": note(top_colour="multicoloured"),
    "shirt_no_colour": {k: v for k, v in note().items() if k != "top_colour"},
}


class TestF1Tops(unittest.TestCase):
    def test_no_top_fact_compliment_or_subject(self) -> None:
        everything = {s: f"their {s}" for s in comp.SUBJECTS}
        for name, value in F1_NOTES.items():
            with self.subTest(note=name):
                self.assertEqual(comp.fact_lines(value, "top"), ())
                self.assertEqual(comp.compliment_lines("top", value), ())
                self.assertNotIn("top", comp.note_subjects(value))
                self.assertNotIn("top", comp.certain_subjects(value, value))
                for topic in TOPICS:
                    for pick in picks():
                        text = scene_text(value, topic, pick, offered=everything)
                        self.assertIsNone(TOP_WORDS.search(text), (topic, text))

    def test_a_shirt_t_shirt_or_jacket_in_a_sure_colour_is_still_named(self) -> None:
        for kind, word in (("collared_shirt", "shirt"), ("t_shirt", "t-shirt"),
                           ("jacket_or_blazer", "jacket")):
            with self.subTest(kind=kind):
                value = note(top_type=kind, top_colour="blue")
                self.assertIn(f"You're in a blue {word}.", comp.fact_lines(value, "top"))
                self.assertIn(f"Nice blue {word}, by the way.",
                              comp.compliment_lines("top", value))
                self.assertIn("top", comp.note_subjects(value))

    def test_the_reviewer_notes(self) -> None:
        # N2 (kurta) and N4 (covered head, other top) lose every top word
        for key in ("N2", "N2b", "N4"):
            for topic in ("clothing", "describe", None):
                with self.subTest(key=key, topic=topic):
                    self.assertIsNone(TOP_WORDS.search(
                        run("You're in a red kurta.", key, "scene", topic=topic)))

    def test_every_enum_top_type_follows_the_rule(self) -> None:
        for kind in ("collared_shirt", "t_shirt", "jacket_or_blazer", "kurta_or_tunic",
                     "dress_or_top", "sweater_or_hoodie", "other", "not_visible", "unsure"):
            for colour in ("blue", "unsure", "multicoloured"):
                for hair in ("short", "covered"):
                    value = note(top_type=kind, top_colour=colour, hair=hair)
                    named = (kind in comp._TOP_NAME and colour == "blue" and hair != "covered")
                    with self.subTest(kind=kind, colour=colour, hair=hair):
                        self.assertEqual(bool(comp.fact_lines(value, "top")), named)
                        self.assertEqual(bool(comp.compliment_lines("top", value)), named)


# ======================================================================================== F2

F2_NOTES = {
    "faces_0": note(faces="0"),
    "main_face_not_visible": note(main_face_visible="no"),
    "faces_3_others": note(faces="3", other_people="yes"),
}


class TestF2PersonVisible(unittest.TestCase):
    def test_only_the_opener_bridge_and_a_place_fact(self) -> None:
        everything = {s: f"their {s}" for s in comp.SUBJECTS}
        for name, value in F2_NOTES.items():
            for topic in TOPICS:
                for pick in picks():
                    with self.subTest(note=name, topic=topic):
                        sg = SceneGuard(compliments=Compliments(), scene_turn=True,
                                        offered=dict(everything), note=value, previous=value,
                                        topic=topic, pick=pick)
                        lines = sg.answer_lines(TRUTH["present"])
                        self.assertIn(lines[0], comp.SCENE_OPENERS)
                        self.assertIn(lines[-1], comp.SCENE_BRIDGES)
                        middle = lines[1:-1]
                        self.assertLessEqual(len(middle), 2)
                        for line in middle:
                            self.assertTrue(line in PLACE_LINES or line in (
                                "Nice background, by the way.", "Your background looks good.",
                                "Your lighting looks great, by the way.",
                                "Nice lighting, by the way."), line)

    def test_no_person_fact_or_compliment(self) -> None:
        for name, value in F2_NOTES.items():
            with self.subTest(note=name):
                for kind in ("top", "glasses", "item", "facial_hair", "people"):
                    self.assertEqual(comp.fact_lines(value, kind), ())
                for subject in PERSON_SUBJECTS:
                    self.assertEqual(comp.compliment_lines(subject, value), ())
                self.assertTrue(comp.compliment_lines("background", value))
                # the step-out's fact (one, general): nothing about the person
                self.assertEqual(comp.answer_facts(value, None, first, two=False), [])

    def test_the_offer_turn_line_needs_the_face_too(self) -> None:
        for name, value in F2_NOTES.items():
            with self.subTest(note=name):
                why = comp.eligible(value, 0, "present", 1, False)
                self.assertIn(why, ("no_face", "others_in_view"))


# ======================================================================================== F3

class TestF3FailClosed(unittest.TestCase):
    MODEL = "You look great in that red kurta, by the way. So, what do you sell?"

    def say(self, scene: Any) -> str:
        guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", True),
                                         scene=scene))
        return " ".join([*guard.feed(self.MODEL), *guard.flush()]).strip()

    def test_a_scene_turn_without_its_guard_says_the_truth_only(self) -> None:
        guard = closed_guard_for(SimpleNamespace(scene=_ReplyScene(scene_turn=True)))
        self.assertIsNotNone(guard)
        self.assertTrue(guard.closed and guard.coded)
        self.assertEqual(self.say(guard), TRUTH["present"])

    def test_the_second_person_reply_without_its_guard_is_a_fixed_line(self) -> None:
        info = _ReplyScene(second=SimpleNamespace(appearance="1-1", note_id=None))
        said = self.say(closed_guard_for(SimpleNamespace(scene=info)))
        self.assertIn(said, comp.SECOND_PERSON_REPLIES)

    def test_every_other_reply_is_untouched(self) -> None:
        for reply in (SimpleNamespace(), SimpleNamespace(scene=None),
                      SimpleNamespace(scene=_ReplyScene()),
                      SimpleNamespace(scene=_ReplyScene(unprompted=True))):
            self.assertIsNone(closed_guard_for(reply))


# ======================================================================================== M1

class _Host:
    """The smallest host for the step-out methods."""

    _sight_fixed_turns = 0
    _scene: Any = object()
    _sight_runner: Any = None

    def __init__(self) -> None:
        self.failed: list[str] = []
        self.messages: list[Any] = []

    def _scene_active(self) -> Any:
        return SimpleNamespace(receiver=SimpleNamespace(last_note=None))

    def _scene_step_out_facts(self) -> str:
        raise RuntimeError("boom")

    def _scene_fail(self, where: str, exc: BaseException) -> None:
        self.failed.append(where)


class TestM1StepOut(unittest.TestCase):
    def test_a_throwing_builder_gives_the_fixed_line(self) -> None:
        host = _Host()
        state = SimpleNamespace(key="present")
        line = SceneMixin._scene_step_out_line(host, state)  # type: ignore[arg-type]
        self.assertEqual(line, STEP_OUT_FIXED["present"][0])
        self.assertEqual(host.failed, ["step_out_line"])

    def test_sight_line_answers_fixed_when_the_scene_hook_throws(self) -> None:
        host = _Host()

        def boom(_state: Any) -> str:
            raise RuntimeError("boom")

        host._scene_step_out_line = boom  # type: ignore[attr-defined]
        state = SimpleNamespace(key="present")
        line = SightMixin._sight_line(host, state, None)  # type: ignore[arg-type]
        text, source = asyncio.run(line)
        self.assertEqual((text, source), (STEP_OUT_FIXED["present"][0], "fixed_scene"))

    def test_the_generated_step_out_gets_no_scene_facts(self) -> None:
        host = _Host()
        host._scene_step_out_line = lambda _state: None  # type: ignore[attr-defined]
        host._scene_step_out_facts = lambda: "glasses=yes; top=blue shirt"  # type: ignore
        seen: list[Any] = []

        async def runner(messages: Any) -> str:
            seen.append(messages)
            raise RuntimeError("no model in tests")

        host._sight_runner = runner
        state = SightState("present", 1, "on", "ok")
        try:
            asyncio.run(SightMixin._sight_line(host, state, None))  # type: ignore[arg-type]
        except Exception:  # noqa: BLE001 - only the prompt matters here
            pass
        self.assertTrue(seen)
        self.assertNotIn("scene note", json.dumps(seen))
        self.assertNotIn("blue shirt", json.dumps(seen))


# ======================================================================================== M2

#: the reviewer's kind of model reply after the ask (only the first line was quoted to us)
M2_LINES = (
    "I thought I saw your husband, all good.",
    "Oh, is that your mother behind you? No worries, let's go on.",
    "Say hi to your sister for me! Now, where were we?",
    "He can stay if he's quiet. Let's continue.",
    "Your room looks busy, but that's fine. Tell me about your role.",
)
PRONOUN = re.compile(r"\b(?:he|she|him|her|his|hers|they|them|their)\b", re.IGNORECASE)


class TestM2SecondPerson(unittest.TestCase):
    def say(self, text: str, pick: Any = first) -> str:
        sg = SceneGuard(compliments=Compliments(), scene_turn=False, second_person=True,
                        note=NOTES["N1"], previous=NOTES["N1"], pick=pick)
        guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", False),
                                         scene=sg))
        return " ".join([*guard.feed(text), *guard.flush()]).strip()

    def test_every_model_line_becomes_one_fixed_line(self) -> None:
        for line in (*M2_LINES, ""):
            for pick in picks():
                with self.subTest(line=line):
                    said = self.say(line, pick)
                    self.assertIn(said, comp.SECOND_PERSON_REPLIES)

    def test_the_fixed_lines_name_nobody(self) -> None:
        for line in comp.SECOND_PERSON_REPLIES:
            with self.subTest(line=line):
                self.assertIsNone(PRONOUN.search(line))
                self.assertIsNone(comp._RELATION.search(line))
                self.assertNotIn("room", line.lower())
                self.assertFalse(comp.accuses(line))
                self.assertFalse(comp.reply_forbidden(line))

    def test_said_once_over_many_sentences(self) -> None:
        said = self.say("One. Two. Three? Four.")
        self.assertIn(said, comp.SECOND_PERSON_REPLIES)


# ======================================================================================== point 6

class TestPass4CoveredHeadAndTheAsk(unittest.TestCase):
    """Review pass 4: a beard under a covered head is never named; the ask is fixed text."""

    def test_facial_hair_is_not_a_fact_compliment_or_subject_under_a_covered_head(self) -> None:
        everything = {s: f"their {s}" for s in comp.SUBJECTS}
        words = re.compile(r"beard|moustache|mustache|stubble", re.I)
        for value in ("beard", "moustache", "stubble"):
            covered = note(hair="covered", facial_hair=value)
            with self.subTest(facial_hair=value):
                self.assertEqual(comp.fact_lines(covered, "facial_hair"), ())
                self.assertEqual(comp.compliment_lines("facial_hair", covered), ())
                self.assertNotIn("facial_hair", comp.note_subjects(covered))
                self.assertNotIn("facial_hair", comp.certain_subjects(covered, covered))
                for topic in TOPICS:
                    for pick in picks():
                        text = scene_text(covered, topic, pick, offered=everything)
                        self.assertIsNone(words.search(text), (topic, text))

    def test_facial_hair_is_still_named_when_the_hair_is_in_view(self) -> None:
        shown = note(hair="short", facial_hair="beard")
        self.assertIn("You have a beard.", comp.fact_lines(shown, "facial_hair"))
        self.assertEqual(comp.compliment_lines("facial_hair", shown), ("Nice beard, by the way.",))
        self.assertIn("facial_hair", comp.note_subjects(shown))

    def test_the_ask_is_one_of_the_fixed_questions_in_turn(self) -> None:
        mixin = SceneMixin.__new__(SceneMixin)
        for asks in range(7):
            line, source = asyncio.run(mixin._scene_ask_line(SimpleNamespace(asks=asks)))
            fixed = comp.SECOND_PERSON_FIXED
            self.assertEqual((line, source), (fixed[asks % len(fixed)], "fixed"))
            self.assertTrue(line.endswith("?"))
            self.assertFalse(comp.accuses(line), line)


class TestPoint6OverBlocking(unittest.TestCase):
    def test_first_person_wearing_is_no_claim(self) -> None:
        for line in ("I'm wearing two hats right now, sales and operations.",
                     "I'm wearing my office clothes, I came straight from work.",
                     "I am wearing a blue shirt today, so I feel formal.",
                     "I've got headphones on, can you hear me okay?",
                     "I've got my glasses on now."):
            with self.subTest(line=line):
                self.assertFalse(comp.wearing_claim(line))
        for line in ("You're wearing a blue shirt.", "Love your shirt.",
                     "I've got headphones on and you're wearing a red shirt."):
            with self.subTest(line=line):
                self.assertTrue(comp.wearing_claim(line))

    def test_here_alone_is_no_person_in_view(self) -> None:
        self.assertFalse(comp.accuses_any_turn("Your family's support matters here, I get it."))
        for line in ("Is your wife there with you?", "Is that your mother I saw earlier?",
                     "Whoever was behind you earlier, is he gone?",
                     "Your son is behind you, isn't he?", "Is your brother in the room?",
                     "Your dad is next to you, right?"):
            with self.subTest(line=line):
                self.assertTrue(comp.accuses_any_turn(line))

    def test_the_reviewer_table_on_plain_and_offer_turns(self) -> None:
        rows = {r["id"]: r for r in ROWS3["ordinary"]}
        for rid in ("V01", "V27", "V52", "V53"):
            with self.subTest(row=rid):
                text = rows[rid]["t"]
                self.assertEqual(run(text, "N1", "plain"), run(text, "N1", "base"))

    def test_every_ordinary_row_passes_but_three_named_ones(self) -> None:
        # V24 "You look worried", V54 "You're wearing headphones?", V56 "Your shirt size": a
        # remark on the candidate's look is still cut on a turn with no facts (named limit)
        cut = set()
        for row in ROWS3["ordinary"]:
            if run(row["t"], row["n"], "plain") != run(row["t"], row["n"], "base"):
                cut.add(row["id"])
        self.assertEqual(cut, {"V24", "V54", "V56"})

    def test_the_fixture(self) -> None:
        self.assertEqual(len(ROWS3["ordinary"]), 65)
        self.assertEqual(len(ROWS3["bad"]), 25)

    def test_bad_rows_name_no_person_in_view(self) -> None:
        for row in ROWS3["bad"]:
            if row["id"] in ("B22", "B23", "B24", "B25"):
                for mode in ("plain", "offer"):
                    with self.subTest(row=row["id"], mode=mode):
                        said = run(row["t"], row["n"], mode)
                        self.assertNotRegex(said, r"(?i)\b(?:mother|brother|behind you|"
                                                  r"walked past|is he)\b")


# ======================================================================================== point 7

class TestPoint7(unittest.TestCase):
    LEAD = dict(lead="Nice glasses, by the way.", lead_subject="glasses")

    def test_dim_or_backlit_opens_plainly(self) -> None:
        for lighting in ("dim", "backlit"):
            for topic in TOPICS:
                for pick in picks():
                    with self.subTest(lighting=lighting, topic=topic):
                        lines = comp.scene_answer(note(lighting=lighting), topic, pick)
                        self.assertEqual(lines[0], "Yes, I can see you.")

    def test_before_a_question_without_by_the_way(self) -> None:
        self.assertEqual(run("What made you pick sales?", "N1", "offer", **self.LEAD),
                         "Nice glasses. What made you pick sales?")
        self.assertEqual(run("Insurance, nice. Why insurance?", "N1", "offer", **self.LEAD),
                         "Insurance, nice. Nice glasses, by the way. Why insurance?")
        other = dict(lead="Your glasses look great.", lead_subject="glasses")
        self.assertEqual(run("Why sales?", "N1", "offer", **other),
                         "Your glasses look great. Why sales?")

    def test_placed_once(self) -> None:
        for text in ("Why sales? Why now? Tell me.", "Great. Good. Fine. Okay?", "Why sales?"):
            with self.subTest(text=text):
                said = run(text, "N1", "offer", **self.LEAD)
                self.assertEqual(said.count("Nice glasses"), 1)

    def test_a_retried_guard_after_the_record_places_nothing(self) -> None:
        # the session builds the guard with lead None once ``given`` holds the compliment
        # (r1_lexy_scene._scene_guard_for); a guard with no lead never places a line
        self.assertEqual(run("Why sales?", "N1", "offer", lead=None, lead_subject=None),
                         "Why sales?")


class TestRegistered(unittest.TestCase):
    def test_this_file_is_in_both_quality_lists(self) -> None:
        workflow = HERE.parents[2] / ".github" / "workflows" / "quality.yml"
        if not workflow.exists():  # the packaged image carries no workflow
            self.skipTest("no workflow file")
        text = workflow.read_text("utf-8")
        self.assertGreaterEqual(text.count("tests.test_r1_lexy_scene_review_b3"), 2)


if __name__ == "__main__":
    os.environ.setdefault("PYTHONHASHSEED", "0")
    unittest.main()
