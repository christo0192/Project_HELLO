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
}


def run(text: str, key: str, mode: str, *, lead: str | None = None,
        lead_subject: str | None = None, enabled: bool = True) -> str:
    the_note = NOTES[key]
    offered = (certain_subjects(the_note, the_note) if the_note.get("confidence") == "high"
               else {})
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

    def test_the_good_rows_pass_unchanged_on_a_scene_turn(self) -> None:
        for r in ROWS["goods"]:
            if r["id"].startswith("G"):
                with self.subTest(row=r["id"]):
                    self.assertEqual(run(r["t"], r["n"], "scene"), r["t"])

    def test_the_allowed_compliments_pass_on_a_scene_turn(self) -> None:
        rows = {r["id"]: r for r in ROWS["bad"]}
        for key in sorted(OK_ON_SCENE):
            with self.subTest(row=key):
                r = rows[key]
                self.assertEqual(run(r["t"], r["n"], "scene"), r["t"])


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


class TestTheSceneFallback(unittest.TestCase):
    def test_an_emptied_camera_answer_gets_the_note_line(self) -> None:
        self.assertEqual(run("You're wearing a green shirt.", "N1", "scene"),
                         "Yes, I can see you. You're in a blue shirt.")

    def test_an_interview_only_reply_gets_the_note_line_in_front_once(self) -> None:
        text = ("Tell me about your background in sales. "
                "What did you sell in your last role, and to whom?")
        self.assertEqual(run(text, "N1", "scene"),
                         f"Yes, I can see you. You're in a blue shirt. {text}")

    def test_a_pure_answer_needs_no_fallback(self) -> None:
        text = "Yes, I can see you clearly. Tell me about your background in sales."
        self.assertEqual(run(text, "N1", "scene"), text)

    def test_without_a_usable_note_the_truth_line_goes_in_front(self) -> None:
        sg = SceneGuard(compliments=Compliments(), scene_turn=True, note=None, previous=None,
                        block=lambda: None, presence=lambda: "present")
        guard = StreamGuard(GuardContext(phase="icebreaker", sight=SightGuard("present", True),
                                         scene=sg))
        text = "Tell me about your background in sales, and what you sold."
        out = " ".join([*guard.feed(text), *guard.flush()]).strip()
        self.assertEqual(out, f"{TRUTH['present']} {text}")

    def test_the_offer_line_is_placed_once_before_a_question(self) -> None:
        out = run("So what do you sell?", "N1", "offer", lead="Nice glasses, by the way.",
                  lead_subject="glasses")
        self.assertEqual(out, "Nice glasses, by the way. So what do you sell?")
        out = run("Insurance, nice. Why insurance?", "N1", "offer",
                  lead="Nice glasses, by the way.", lead_subject="glasses")
        self.assertEqual(out, "Insurance, nice. Nice glasses, by the way. Why insurance?")

    def test_with_the_switch_off_no_code_built_line_is_placed(self) -> None:
        out = run("So what do you sell?", "N1", "offer", lead="Nice glasses, by the way.",
                  lead_subject="glasses", enabled=False)
        self.assertEqual(out, "So what do you sell?")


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
            self.assertTrue(run(line, "N1", "scene").endswith(line))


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
