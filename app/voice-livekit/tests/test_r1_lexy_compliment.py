"""Lexy's compliment rules and scene text checks (``r1_lexy_compliment``): pure, no SDK."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from r1_lexy_compliment import (  # noqa: E402
    MEASURED,
    SECOND_PERSON_FIXED,
    SUBJECTS,
    UNMEASURED,
    Compliments,
    accuses,
    certain,
    certain_subjects,
    eligible,
    find,
    note_subjects,
    noun_subjects,
    option_block,
    reply_forbidden,
    scene_question,
    second_person_line_ok,
    strip_clauses,
    value_ok,
)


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


_SAME: Any = object()


def judge(c: Compliments, sentence: str, n: dict[str, Any] | None = None,
          previous: Any = _SAME, *, offered: dict[str, str] | None = None,
          taken: bool = False, unprompted: bool = True) -> tuple[str, str | None, list[str]]:
    n = note() if n is None else n
    prev = n if previous is _SAME else previous
    return c.judge(
        sentence, offered=certain_subjects(n, prev) if offered is None else offered, note=n,
        unprompted=unprompted, presence="present", episode_open=False, taken=taken,
        previous=prev,
    )


class TestSubjects(unittest.TestCase):
    def test_the_nine_subjects_split_measured_and_unmeasured(self) -> None:
        self.assertEqual(set(SUBJECTS), set(MEASURED) | set(UNMEASURED))
        self.assertEqual(set(MEASURED), {"glasses", "top", "background", "lighting", "facial_hair"})
        self.assertEqual(set(UNMEASURED), {"smile", "hair", "accessories", "overall_look"})

    def test_find_names_each_subject(self) -> None:
        cases = {
            "Those glasses look great on you.": "glasses",
            "I love your blue shirt.": "top",
            "Nice beard!": "facial_hair",
            "You have a lovely smile.": "smile",
            "You look sharp today.": "overall_look",
            "Your shelves look tidy.": "background",
            "Love the watch.": "accessories",
            "Great lighting, by the way.": "lighting",
        }
        for sentence, subject in cases.items():
            self.assertEqual(find(sentence), [subject], sentence)

    def test_note_subjects_only_backed_values(self) -> None:
        n = note(glasses="no", hair="unsure", accessories=["none"], smiling="no",
                 lighting="dim", facial_hair="none")
        subjects = note_subjects(n)
        for absent in ("glasses", "hair", "accessories", "smile", "lighting", "facial_hair"):
            self.assertNotIn(absent, subjects)
        self.assertIn("top", subjects)


class TestValues(unittest.TestCase):
    def test_a_wrong_colour_or_type_fails(self) -> None:
        n = note()
        self.assertTrue(value_ok("top", "I love your blue shirt", n))
        self.assertFalse(value_ok("top", "I love your red shirt", n))
        self.assertFalse(value_ok("top", "I love your blue hoodie", n))

    def test_sunglasses_and_wrong_hair_and_wrong_item_fail(self) -> None:
        n = note()
        self.assertFalse(value_ok("glasses", "nice sunglasses", n))
        self.assertFalse(value_ok("hair", "your long hair looks great", n))
        self.assertTrue(value_ok("hair", "your short hair looks great", n))
        self.assertFalse(value_ok("accessories", "lovely earrings", n))
        self.assertTrue(value_ok("accessories", "nice watch", n))

    def test_a_colour_on_anything_but_the_top_fails(self) -> None:
        self.assertFalse(value_ok("glasses", "your black glasses look great", note()))


class TestNeverList(unittest.TestCase):
    def test_forbidden_topics_are_found(self) -> None:
        for sentence in ("Your skin looks great.", "You look young.", "You look beautiful.",
                         "Your hijab is lovely."):
            self.assertTrue(reply_forbidden(sentence), sentence)
            self.assertEqual(find(sentence), [], sentence)

    def test_the_clause_cutter_keeps_the_rest(self) -> None:
        out, cut = strip_clauses("Thanks for that, you look beautiful.",
                                 lambda c: bool(reply_forbidden(c)))
        self.assertTrue(cut)
        self.assertNotIn("beautiful", out)
        self.assertIn("Thanks", out)

    def test_accusing_is_found_and_asking_is_not(self) -> None:
        self.assertTrue(accuses("Is someone there helping you cheat?"))
        self.assertFalse(accuses("Is anyone there with you right now?"))


class TestOnePerTurn(unittest.TestCase):
    def test_one_compliment_per_sentence_and_turn(self) -> None:
        c = Compliments()
        said, kept, why = judge(c, "Those glasses really suit you.")
        self.assertEqual((said, kept, why), ("Those glasses really suit you.", "glasses", []))
        said, kept, why = judge(c, "Nice beard too!", taken=True)
        self.assertEqual((said, kept), ("", None))
        self.assertEqual(why, ["second_compliment"])

    def test_a_wrong_value_clause_goes_and_the_true_one_stays(self) -> None:
        said, kept, why = judge(Compliments(), "Love the red shirt, and your glasses suit you.")
        self.assertEqual(kept, "glasses")
        self.assertNotIn("red", said)
        self.assertEqual(why, ["wrong_value"])

    def test_not_offered_goes(self) -> None:
        said, kept, why = judge(Compliments(), "Nice beard!", offered={"glasses": "g"})
        self.assertEqual((said, kept, why), ("", None, ["not_offered"]))

    def test_prompted_must_be_a_different_subject(self) -> None:
        c = Compliments()
        c.record("glasses", True, "1-1")
        said, kept, why = judge(c, "Those glasses really suit you.", unprompted=False)
        self.assertEqual(why, ["repeat"])
        subjects, reason = c.options(camera="see_me", note=note(), note_age_ms=1000,
                                     presence="present", faces=1, episode_open=False,
                                     previous=note())
        self.assertNotIn("glasses", subjects)
        self.assertEqual(reason, "")

    def test_at_most_one_unprompted_and_one_prompted(self) -> None:
        c = Compliments()
        c.record("glasses", True, "1-1")
        self.assertEqual(c.options(camera=None, note=note(), note_age_ms=1000,
                                   presence="present", faces=1, episode_open=False)[1], "done")
        c.record("top", False, "1-2")
        self.assertEqual(c.options(camera="see_me", note=note(), note_age_ms=1000,
                                   presence="present", faces=1, episode_open=False)[1],
                         "prompted_done")

    def test_offers_are_capped_and_not_counted_without_count(self) -> None:
        c = Compliments()
        for _ in range(5):
            c.options(camera=None, note=note(), note_age_ms=1000, presence="present", faces=1,
                      episode_open=False, count=False)
        self.assertEqual(c.offers, 0)
        c.offers = c.max_offers
        self.assertEqual(c.options(camera=None, note=note(), note_age_ms=1000,
                                   presence="present", faces=1, episode_open=False)[1],
                         "offers_used")

    def test_a_people_question_gets_no_offer(self) -> None:
        self.assertEqual(Compliments().options(
            camera="people", note=note(), note_age_ms=1000, presence="present", faces=1,
            episode_open=False)[1], "people_question")

    def test_switch_off_offers_nothing_and_judges_everything_out(self) -> None:
        c = Compliments(enabled=False)
        self.assertEqual(c.options(camera=None, note=note(), note_age_ms=1, presence="present",
                                   faces=1, episode_open=False), ({}, "off"))
        self.assertEqual(judge(c, "Those glasses really suit you.")[2], ["off"])


class TestEligible(unittest.TestCase):
    def test_reasons(self) -> None:
        self.assertEqual(eligible(note(), 1000, "present", 1, True), "face_missing")
        self.assertEqual(eligible(note(), 1000, "present", 1, False, True), "face_line")
        self.assertEqual(eligible(None, None, "present", 1, False), "no_note")
        self.assertEqual(eligible(note(), 10_001, "present", 1, False), "stale_note")
        self.assertIsNone(eligible(note(), 10_000, "present", 1, False))
        self.assertEqual(eligible(note(confidence="low"), 1, "present", 1, False),
                         "low_confidence")
        self.assertEqual(eligible(note(), 1, "absent", 1, False), "no_face")
        self.assertEqual(eligible(note(other_people="unsure"), 1, "present", 1, False),
                         "others_in_view")
        self.assertEqual(eligible(note(), 1, "present", 2, False), "others_in_view")


class TestCertainty(unittest.TestCase):
    def test_one_note_backs_measured_subjects_only(self) -> None:
        n = note()
        for subject in MEASURED:
            self.assertTrue(certain(subject, n, None), subject)
        for subject in UNMEASURED:
            self.assertFalse(certain(subject, n, None), subject)
        self.assertEqual(set(certain_subjects(n, None)), set(MEASURED))

    def test_two_agreeing_notes_back_unmeasured_subjects(self) -> None:
        for subject in UNMEASURED:
            self.assertTrue(certain(subject, note(), note()), subject)

    def test_disagreeing_or_unsure_notes_do_not(self) -> None:
        self.assertFalse(certain("hair", note(), note(hair="medium")))
        self.assertFalse(certain("smile", note(), note(smiling="unsure")))
        self.assertFalse(certain("overall_look", note(), note(overall_look="casual")))
        self.assertFalse(certain("smile", note(), note(confidence="low")))
        self.assertFalse(certain("glasses", note(confidence="low"), None))

    def test_accessories_need_the_same_item(self) -> None:
        self.assertFalse(certain("accessories", note(accessories=["watch"]),
                                 note(accessories=["ring"])))
        both = note(accessories=["ring", "watch"])
        self.assertTrue(certain("accessories", both, note(accessories=["watch"]), "nice watch"))
        self.assertFalse(certain("accessories", both, note(accessories=["watch"]), "nice ring"))
        self.assertEqual(certain_subjects(both, note(accessories=["watch"]))["accessories"],
                         "their watch")
        self.assertFalse(certain("accessories", note(accessories=["unsure"]), note()))

    def test_the_judge_drops_an_uncertain_smile(self) -> None:
        said, kept, why = judge(Compliments(), "Your smile is lovely.", previous=None,
                                offered={"smile": "their smile"})
        self.assertEqual((said, kept, why), ("", None, ["uncertain"]))


class TestSceneText(unittest.TestCase):
    def test_scene_questions(self) -> None:
        cases = {
            "hey, can you see me?": "see_me", "what am I wearing?": "clothing",
            "what's behind me?": "background", "how many people can you see?": "people",
            "do I have a beard?": "facial_hair", "how do I look?": "describe",
        }
        for text, category in cases.items():
            self.assertEqual(scene_question(text), category, text)
        self.assertIsNone(scene_question("what is the capital of France?"))
        self.assertIsNone(scene_question(None))

    def test_noun_subjects_need_you_or_a_top(self) -> None:
        self.assertEqual(noun_subjects("You're wearing a blue shirt."), ["top"])
        self.assertEqual(noun_subjects("Looks like a red shirt to me."), ["top"])
        self.assertEqual(noun_subjects("The sky is blue."), [])

    def test_a_sentence_wrong_as_a_whole_goes_whole(self) -> None:
        # the defect fix: the whole remainder is checked again, so a sentence that is wrong only
        # as a whole (no single clause at fault) is not said
        text = "I can't make out earrings, but I can see your watch."
        self.assertEqual(strip_clauses(text, lambda c: "earrings" in c and "your" in c),
                         ("", True))

    def test_a_cut_never_leaves_a_dangling_fragment(self) -> None:
        for text, gone in (("You're wearing a red shirt, I think.", "red"),
                           ("You have a beard, which suits you.", "beard"),
                           ("Yes, you're wearing a red shirt.", "red"),
                           ("Lovely turban, it really suits you.", "turban")):
            with self.subTest(text=text):
                self.assertEqual(strip_clauses(text, lambda c, g=gone: g in c), ("", True))
        self.assertEqual(
            strip_clauses("Thank you, and nice turban.", lambda c: "turban" in c),
            ("Thank you.", True),
        )
        self.assertEqual(
            strip_clauses("Your skin looks great, and tell me about your role.",
                          lambda c: "skin" in c),
            ("Tell me about your role.", True),
        )

    def test_asking_for_help_from_someone_accuses(self) -> None:
        self.assertTrue(accuses("Are you getting help from someone off camera?"))
        self.assertFalse(second_person_line_ok("Are you getting help from someone off camera?"))

    def test_option_block_names_only_the_given_subjects(self) -> None:
        block = option_block({"glasses": "their glasses"})
        self.assertTrue(block.startswith("[compliment option:"))
        self.assertIn("glasses = their glasses", block)

    def test_second_person_lines(self) -> None:
        for line in SECOND_PERSON_FIXED:
            self.assertTrue(second_person_line_ok(line), line)
        self.assertFalse(second_person_line_ok("Are you cheating with someone?"))
        self.assertFalse(second_person_line_ok("Is anyone there with you"))
        self.assertFalse(second_person_line_ok("I heard voices, is anyone there?"))
        self.assertFalse(second_person_line_ok(" ".join(["word"] * 21) + "?"))


if __name__ == "__main__":
    unittest.main()
