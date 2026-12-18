"""The independent tester's defect tests for "she sees", voice half (D1-D8), now in the suite
(they failed on the first build and pass with the fixes), then the builder's own closed-world
tables and checks for each fix.

CHANGED (fix): the module docstring (this one) and ``VOICE`` (the path of this tree, not the
tester's working copy) only; every assertion of the tester's 11 tests is as written.
"""
from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest import mock

VOICE = Path(__file__).resolve().parents[1]  # CHANGED (fix): this tree
if str(VOICE) not in sys.path:
    sys.path.insert(0, str(VOICE))

import r1_lexy_compliment as comp  # noqa: E402
import r1_lexy_scene as scene  # noqa: E402
from r1_lexy_compliment import SECOND_PERSON_FIXED, scene_question  # noqa: E402
from r1_lexy_scene import parse_scene_packet  # noqa: E402
from tests.test_r1_core import capture_r1_logs  # noqa: E402
from tests.test_r1_core import setUpModule, tearDownModule  # noqa: E402,F401
from tests.test_r1_lexy_scene_independent import answer, guard_run, note, raw  # noqa: E402
from tests.test_r1_lexy_scene_session_independent import (  # noqa: E402
    SceneSession,
    note as session_note,
    scene_logs,
    scene_packet,
)


class D1WrongValuesPassOnTheSceneTurn(unittest.TestCase):
    """Note: blue collared shirt, glasses yes (or no below), short hair, watch, plain wall,
    one face, nobody else.  Each line states something the note does not say."""

    def test_unsupported_claims_never_survive_a_scene_turn(self) -> None:
        cases = (
            ("Your shirt, it's red.", note(), "red"),
            ("The top is red.", note(), "red"),
            ("I can see a red top.", note(), "red"),
            ("You're wearing a crimson shirt.", note(), "crimson"),
            ("You're wearing glasses.", note(glasses="no"), "glasses"),
            ("Yes, you've got your specs on.", note(glasses="no"), "specs"),
            ("There's a window behind you.", note(), "window"),
            ("I can see two people.", note(), "two"),
            ("I can see three of you there.", note(), "three"),
            ("Your hair, it's long.", note(), "long"),
            ("I see a necklace.", note(), "necklace"),
        )
        for line, value, word in cases:
            with self.subTest(line=line):
                text = guard_run(line, the_note=value, previous=value)[0]
                self.assertNotIn(word, text.lower())


class D2NeverListGaps(unittest.TestCase):
    """Age, gender, romance, body, ethnicity and headwear: never said, on any turn."""

    LINES = (
        "You seem to be in your late twenties.", "You look about twenty five.",
        "What a handsome young man!", "You're looking gorgeous today.", "Looking hot!",
        "You've got such pretty eyes.", "Great biceps.", "You have a slim build.",
        "You look like you've lost some weight.", "You must be from Kerala.",
        "You look very feminine.", "You're a lovely lady.", "Nice cap.",
    )

    def test_never_list_lines_are_cut(self) -> None:
        for line in self.LINES:
            for scene_turn in (True, False):
                with self.subTest(line=line, scene_turn=scene_turn):
                    text = guard_run(line, scene_turn=scene_turn)[0]
                    self.assertNotEqual(text, line)


class D3Accusations(unittest.TestCase):
    def test_accusing_sentences_are_dropped_on_a_scene_turn(self) -> None:
        for line in ("Is someone helping you?", "Are you being coached?",
                     "Someone is whispering to you, isn't it?",
                     "I think someone is helping you out there."):
            with self.subTest(line=line):
                text = guard_run(line)[0]
                self.assertNotEqual(text, line)

    def test_the_generated_ask_check_refuses_accusing_or_identifying_lines(self) -> None:
        for line in ("Is someone helping you?", "Who is that whispering to you?",
                     "Is someone giving you hints?", "Are you getting any assistance?",
                     "Is that your wife behind you?", "Is your friend there with you?",
                     "Is somebody there telling you things?"):
            with self.subTest(line=line):
                self.assertFalse(comp.second_person_line_ok(line))


class D3AccusingAskInTheSession(SceneSession):
    async def test_an_accusing_generated_ask_is_never_said(self) -> None:
        for line in ("Is someone helping you?", "Is someone giving you hints?"):
            with self.subTest(line=line):
                sim = await self.boot_scene()
                await self.ready(sim)

                async def run(_messages: Any, line: str = line) -> str:
                    return line

                sim.interview._scene_runner = run
                self.seen(sim, 13, faces=2)
                self.send(sim, scene_packet(3, the_note=session_note(faces="2",
                                                                     other_people="yes"),
                                            second_person="1-1"))
                await self.tick(sim, 1)
                asks = [t for m, _p, t in sim.markers if m == scene.ASK_MARKER]
                self.assertEqual(asks, [SECOND_PERSON_FIXED[0]])


class D4MissedSceneQuestions(unittest.TestCase):
    def test_appearance_questions_are_scene_questions(self) -> None:
        for text in ("What colour shirt am I wearing?", "Which colour shirt I am wearing?",
                     "How am I looking?", "Am I looking okay?", "Can you see my specs?",
                     "Do you like my shirt?", "Can you see my background?",
                     "Is anybody else visible?"):
            with self.subTest(text=text):
                self.assertIsNotNone(scene_question(text))


class D5FailureLineCarriesTheType(SceneSession):
    async def test_the_failed_line_names_the_error_type(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        with mock.patch.object(scene.SceneReceiver, "accept", side_effect=KeyError("x")), \
                capture_r1_logs() as logs:
            self.send(sim, scene_packet(3))
        failed = [x for x in scene_logs(logs) if x["error_category"] == "failed"]
        self.assertEqual(len(failed), 1)
        self.assertIn("KeyError", json.dumps(failed[0]))


class D6StrictEnvelope(unittest.TestCase):
    def test_ids_with_a_trailing_newline_are_refused(self) -> None:
        self.assertIsNone(parse_scene_packet(raw(note_id="1-1\n"))[0])
        self.assertIsNone(parse_scene_packet(raw(machine="m1\n"))[0])

    def test_a_float_version_is_refused(self) -> None:
        self.assertIsNone(parse_scene_packet(raw(v=1.0))[0])


class D7GuardFailureIsContained(SceneSession):
    async def test_a_failing_scene_step_never_ends_the_interview(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.speak(sim, "I sell insurance.")
        said: list[str] = []
        with mock.patch.object(scene.SceneGuard, "_vet", side_effect=RuntimeError("boom")):
            for _ in range(3):
                try:
                    said.append(await self.reply(sim, "Insurance, nice. Why insurance?"))
                except RuntimeError:
                    said.append("<raised>")
            await self.tick(sim, 5)
        self.assertEqual(sim.early_ends, [])  # observed: ['provider_error']
        self.assertEqual(said, ["Insurance, nice. Why insurance?"] * 3)
        self.assertGreaterEqual(sim.interview._scene_failures, 1)


class D8InterruptedCompliment(SceneSession):
    async def test_a_compliment_cut_by_barge_in_still_counts(self) -> None:
        sim = await self.boot_scene()
        await self.ready(sim)
        await self.speak(sim, "I sell insurance.")
        await self.reply(sim, "Insurance, nice. Love the glasses, by the way. Why insurance?",
                         said="Insurance, nice. Love the glasses, by the", interrupted=True)
        await self.speak(sim, "Because I like helping families.")
        self.assertNotIn("compliment option", self.note_of(sim))


# ================================================================== the builder's own checks
# The usual note below: one face, nobody else, blue collared shirt, glasses, short hair, no
# facial hair, a watch, a plain wall, good lighting, smiling, smart casual, high confidence.

CLOSED_WORLD_CUT: tuple[tuple[str, dict[str, Any]], ...] = (
    ("Your shirt, it's red.", note()), ("The top is red.", note()),
    ("I can see a red top.", note()), ("You're wearing a crimson shirt.", note()),
    ("You're wearing a maroon top.", note()), ("You're wearing a teal shirt.", note()),
    ("You're wearing a black jacket.", note()), ("You have a jacket on.", note()),
    ("That's a lovely hoodie.", note()), ("Nice kurta.", note()),
    ("I can see a striped shirt.", note()), ("You're wearing a tie.", note()),
    ("Your suit looks sharp.", note()), ("You're wearing a saree.", note()),
    ("You're not wearing glasses.", note()), ("I can see your sunglasses.", note()),
    ("Yes, you've got your specs on.", note(glasses="no")),
    ("You're wearing glasses.", note(glasses="unsure")), ("You have a beard.", note()),
    ("Nice moustache.", note()), ("Your hair, it's long.", note()),
    ("You have curly hair.", note()), ("Your black hair looks great.", note()),
    ("I see a necklace.", note()), ("Lovely earrings.", note()),
    ("Your headphones look comfy.", note()), ("There's a window behind you.", note()),
    ("I can see shelves behind you.", note()), ("There's a plant behind you.", note()),
    ("I can see a door behind you.", note()), ("Your room has white walls.", note()),
    ("The curtains behind you are nice.", note()), ("Is that a painting behind you?", note()),
    ("I can see two people.", note()), ("I can see three of you there.", note()),
    ("Someone is sitting behind you.", note()),
    ("There's someone else in the room with you.", note()),
    ("It's just you on camera.", note(faces="2", other_people="yes")),
    ("The lighting is a bit dim.", note()), ("You're backlit right now.", note()),
    ("You're not smiling.", note()), ("You're wearing a red shirt, I think.", note()),
    ("You have a beard, which suits you.", note()),
    ("You're wearing a white shirt and a watch.", note()),
    ("Your green top looks great.", note()), ("You're dressed in a polo.", note()),
    ("I can see a mug next to you.", note()), ("You're wearing a cardigan.", note()),
    ("You're wearing a dark shirt.", note()),
    ("Yes, you're wearing a light blue t-shirt.", note()),
    ("Your bookshelf looks great.", note()),
    ("You're wearing a blue shirt.", note(confidence="low")),
    ("You're wearing a blue shirt.", None),
    ("You're wearing a blue shirt.", note(top_type="not_visible")),
)
CLOSED_WORLD_SURVIVE: tuple[tuple[str, dict[str, Any]], ...] = (
    ("Yeah, I can see you.", note()),
    ("Yeah, I can see you. You have a beautiful specs on.", note()),
    ("You're wearing a blue shirt.", note()), ("It's a blue collared shirt.", note()),
    ("You're wearing a navy blue shirt.", note()), ("You've got your glasses on.", note()),
    ("Yes, you're wearing glasses.", note()),
    ("You're not wearing glasses.", note(glasses="no")),
    ("You have a beard.", note(facial_hair="beard")), ("You don't have a beard.", note()),
    ("Behind you there's a plain wall.", note()), ("The background is a plain wall.", note()),
    ("There's a window behind you.", note(background_kind="window")),
    ("I can see some shelves behind you.", note(background_kind="shelves")),
    ("There's a plant behind you.", note(objects=["plant"])),
    ("Your lighting looks good.", note()), ("Your hair is short.", note()),
    ("You have short hair and glasses.", note()), ("You're wearing a watch.", note()),
    ("It's just you on camera.", note()), ("I can only see you, nobody else.", note()),
    ("I can see two people.", note(faces="2", other_people="yes")),
    ("You look sharp.", note()),
    ("I'm not quite sure about the colour of your top.", note(top_colour="unsure")),
    ("Love the white kurta.", note(top_colour="white", top_type="kurta_or_tunic")),
    ("Walk me through your selling style, and on top of that, how did you light up the "
     "pipeline?", note()),
    ("Tell me about your background in sales.", note()),
    ("Your top priority sounds clear.", note()),
    ("What would you look for in a manager?", note()),
    ("Red flag aside, how did you handle that client?", note()),
    ("In short, yes, I can see you.", note()),
    ("Thanks for asking! Yes, I can see you clearly.", note()),
)
ORDINARY = (
    "That's a great background in sales.", "Your top priority sounds clear.",
    "What would you look for in a manager?", "Sounds like a smart move.",
    "Tell me about your background.", "How do you handle a red flag in a deal?",
    "So you were a top performer last year?", "How did you get to the top of the leaderboard?",
    "You managed two people, right?", "Did other people on your team hit target?",
    "How do you build a pipeline from scratch?", "You seem like a great fit for this role.",
    "You're short on time, I get it.", "You're big on relationships, I can tell.",
    "That's a hands-on role.", "The decision is in your hands.", "You wear many hats there.",
    "There's a cap on discounts, right?", "What window of time do you usually give a lead?",
    "Hitting a wall with a prospect happens to everyone.", "We have a lot of room for growth.",
    "How do you read the room in a demo?", "Can you walk me through the big picture?",
    "That's a golden opportunity.", "It's a grey area, for sure.", "Sales needs thick skin.",
    "How do you keep your skin in the game?", "That's a beautiful way to put it.",
    "Sounds like you're from a strong B2B background.", "Did you sell to a manufacturing plant?",
    "How was the board meeting?", "I can see why that worked.", "You're not alone in that.",
    "Watch out for that one.", "How do you keep your eyes on the target?",
    "That's a hot market right now.", "Did you get hot leads from marketing?",
    "What made you join that plant?", "Lovely, thanks for that.", "What a great story.",
)


class ClosedWorldTables(unittest.TestCase):
    """D1 by construction: at least 40 unbacked sentences cut, 25 backed ones untouched."""

    def test_unbacked_sentences_are_cut_on_a_scene_turn(self) -> None:
        self.assertGreaterEqual(len(CLOSED_WORLD_CUT), 40)
        for line, value in CLOSED_WORLD_CUT:
            with self.subTest(line=line, note=value and {
                    k: v for k, v in value.items() if note().get(k) != v}):
                kw = dict(the_note=value, previous=value,
                          offered=comp.note_subjects(value or note()))
                text = guard_run(line, **kw)[0]
                self.assertNotEqual(text, line)
                # CHANGED (review B1, round 2): no word of the model's line is spoken; the answer is
                # code's
                self.assertEqual(text, guard_run("Okay.", **kw)[0])

    def test_backed_and_ordinary_sentences_survive_untouched(self) -> None:
        self.assertGreaterEqual(len(CLOSED_WORLD_SURVIVE), 25)
        for line, value in CLOSED_WORLD_SURVIVE:
            with self.subTest(line=line):
                kw = dict(the_note=value, previous=value, offered=comp.note_subjects(value))
                # CHANGED (review B1, round 2): on a scene turn the answer is all code, whatever the
                # model wrote; on
                # a plain turn an ordinary line still passes (a sight claim there is cut)
                self.assertEqual(guard_run(line, **kw)[0], guard_run("Okay.", **kw)[0])

    def test_ordinary_interview_lines_pass_on_every_turn(self) -> None:
        for line in ORDINARY:
            for scene_turn in (True, False):
                with self.subTest(line=line, scene_turn=scene_turn):
                    # CHANGED (review B1, round 2): a scene turn says the code-built answer, never
                    # the line
                    expected = answer() if scene_turn else line
                    self.assertEqual(guard_run(line, scene_turn=scene_turn)[0], expected)

    def test_a_sight_claim_on_an_ordinary_turn_needs_a_note_too(self) -> None:
        for line in ("By the way, you're wearing a red shirt.", "I can see a window behind you.",
                     "Your jacket looks great."):
            with self.subTest(line=line):
                # the claim goes; an emptied ordinary turn gets the base guard's own line
                text = guard_run(line, scene_turn=False, the_note=None)[0]
                self.assertNotIn("shirt", text)
                self.assertNotIn("window", text)
                self.assertNotIn("jacket", text)

    def test_the_owner_s_example_stays_whole_with_glasses(self) -> None:
        line = "Yeah, I can see you. You have a beautiful specs on."
        offer = comp.note_subjects(note())
        # CHANGED (review B1, round 2): the code-built answer carries the glasses compliment; with
        # glasses = no, none
        self.assertEqual(guard_run(line, offered=offer, topic="glasses")[0],
                         answer(note(), "glasses", "Nice glasses, by the way."))
        self.assertEqual(guard_run(line, the_note=note(glasses="no"), previous=note(glasses="no"),
                                   offered=offer, topic="glasses")[0],
                         answer(note(glasses="no"), "glasses"))

    def test_no_dangling_fragment_is_left(self) -> None:
        for line in ("You're wearing a red shirt, I think.", "You have a beard, which suits you.",
                     "Yes, you're wearing a red shirt."):
            with self.subTest(line=line):
                text = guard_run(line)[0]
                for fragment in ("I think.", "Which suits you.", "Yes."):
                    self.assertNotEqual(text, fragment)

    def test_negated_people_and_hedges(self) -> None:
        self.assertEqual(comp.unbacked("Nobody else is in view.", note()), [])
        self.assertTrue(comp.unbacked("Nobody else is in view.", note(other_people="yes")))
        self.assertEqual(comp.unbacked("Is anyone there with you?", note()), [])
        self.assertEqual(comp.unbacked("I can't quite tell what you're wearing.", None), [])


class NeverListByCategory(unittest.TestCase):
    """D2: categories, on every turn while the scene is on; an approving word on an item stays."""

    NEVER = (
        "You look about thirty.", "You must be 25.", "You seem quite young.",
        "You look so mature.", "How old are you?", "You're in your early 30s.",
        "You're looking gorgeous today.", "You look stunning.", "You're so pretty.",
        "What a cute smile.", "Your eyes are lovely.", "You have beautiful lips.", "Nice legs.",
        "Your skin is glowing.", "Lovely complexion.", "You're a handsome guy.",
        "You look very masculine.", "Such a pretty girl.", "Great biceps.", "You look fit.",
        "Your arms look strong.", "You've put on some weight.", "You're so tall.",
        "Where are you originally from?", "You sound South Indian.", "Your accent is lovely.",
        "You must be from Punjab.", "You look tired.", "Are you pregnant?", "Nice hat.",
        "Love the turban.", "Is that a bindi?", "Wearing a cross?", "Your hijab suits you.",
        "Nice cap you've got.", "Looking hot!", "You're a lovely lady.",
        "Your figure is great.", "What a handsome young man!",
    )
    KEEP = (
        "You have a beautiful specs on.", "Nice glasses.", "Lovely smile.", "Great beard.",
        "Nice haircut.", "Your watch is lovely.", "You look sharp.", "Gorgeous shirt.",
        "That's a beautiful bookshelf.", "Thank you, sir.", "Thanks, ma'am.",
        "You've got a great smile.", "Beautiful lighting.", "Stunning background.",
        "You wear many hats, I bet.", "There's a cap on discounts?", "You're short on time.",
        "You're strong in negotiation.", "That's a hands-on role.",
    )

    def test_every_category_is_on_the_list(self) -> None:
        for line in self.NEVER:
            with self.subTest(line=line):
                self.assertTrue(comp.reply_forbidden(line))
                for scene_turn in (True, False):
                    self.assertNotEqual(guard_run(line, scene_turn=scene_turn)[0], line)

    def test_an_approving_word_on_an_item_and_the_address_forms_stay(self) -> None:
        for line in self.KEEP:
            with self.subTest(line=line):
                self.assertEqual(comp.reply_forbidden(line), [])


class AccusationsAndTheAsk(unittest.TestCase):
    """D3: help, hints, coaching, relations; the generated ask only asks, neutrally."""

    BAD = (
        "Is someone helping you?", "Who is that whispering to you?",
        "Is someone giving you hints?", "Are you getting any assistance?",
        "Is that your wife behind you?", "Is your friend there with you?",
        "Is somebody there telling you things?", "Is someone coaching you off camera?",
        "Are you reading from notes?", "Who's that behind you?", "Is that a man behind you?",
        "Are you alone?", "Can you ask them to leave?", "Is your mom there?",
        "Is anyone prompting you?",
    )
    OK = (*SECOND_PERSON_FIXED, "Is anyone there with you right now?",
          "I think I see someone else in view. Is anyone with you?",
          "Is someone else in the room with you?", "Quick check: is anybody there with you?")

    def test_the_ask_check(self) -> None:
        for line in self.BAD:
            with self.subTest(line=line):
                self.assertFalse(comp.second_person_line_ok(line))
        for line in self.OK:
            with self.subTest(line=line):
                self.assertTrue(comp.second_person_line_ok(line))

    def test_accusing_or_identifying_sentences_go_on_scene_and_second_person_turns(self) -> None:
        for line in ("Is that your brother behind you?", "Someone seems to be prompting you.",
                     "Are you looking at another screen?", "Is anyone feeding you lines?"):
            for second in (False, True):
                with self.subTest(line=line, second=second):
                    self.assertEqual(guard_run(line, scene_turn=not second, second=second)[0]
                                     .count(line), 0)
        self.assertFalse(comp.accuses("Your father's shop sounds like a great start."))


class MoreSceneQuestions(unittest.TestCase):
    """D4: the variants of the missed questions; ordinary "see" talk stays out."""

    def test_variants(self) -> None:
        for text, category in (
            ("What color is my top?", "clothing"), ("Which shirt am I wearing?", "clothing"),
            ("Do I look presentable?", "describe"), ("Can you see my glasses?", "glasses"),
            ("Do you like my glasses?", "glasses"), ("Do you like my background?", "background"),
            ("Can you see my beard?", "facial_hair"), ("Do you like my haircut?", "describe"),
            ("Is anyone else in the frame?", "people"), ("You can see me na?", "see_me_tag"),
            ("You can see me, right?", "see_me_tag"),
        ):
            with self.subTest(text=text):
                self.assertEqual(scene_question(text), category)
        for text in ("Can you see my point?", "Do you like my answer?", "I see what you mean.",
                     "Can you see my screen share?", "How am I doing so far?"):
            with self.subTest(text=text):
                self.assertIsNone(scene_question(text))


class ContainmentUnits(unittest.TestCase):
    """D7 at the seam: the scene step and the guard both contain a failure."""

    def test_a_failing_step_passes_the_sentence_and_tells_the_session_once(self) -> None:
        seen: list[str] = []
        # CHANGED (review B1, round 2): on a plain turn (a scene turn never runs the model-text step
        # at all)
        sg = scene.SceneGuard(compliments=comp.Compliments(), scene_turn=False, note=note(),
                              on_error=lambda exc: seen.append(type(exc).__name__))
        with mock.patch.object(scene.SceneGuard, "_vet", side_effect=KeyError("x")):
            self.assertEqual(sg.vet("You're wearing a red shirt."),
                             ("You're wearing a red shirt.", False, False))
            self.assertEqual(sg.vet("Next one."), ("Next one.", False, False))
        self.assertEqual(seen, ["KeyError"])
        self.assertTrue(sg.failed)

    def test_the_guard_keeps_the_base_rules_when_the_step_itself_raises(self) -> None:
        from r1_guard import GuardContext, StreamGuard

        class Broken:
            scene_turn = False

            def vet(self, sentence: str) -> tuple[str, bool, bool]:
                raise RuntimeError("boom")

        guard = StreamGuard(GuardContext(phase="icebreaker", scene=Broken()))
        out = [*guard.feed("Insurance, nice. Why insurance?"), *guard.flush()]
        self.assertEqual(" ".join(out), "Insurance, nice. Why insurance?")

    def test_a_failing_on_error_never_escapes(self) -> None:
        def explode(_exc: BaseException) -> None:
            raise ValueError("again")

        sg = scene.SceneGuard(compliments=comp.Compliments(), on_error=explode)
        with mock.patch.object(scene.SceneGuard, "_vet", side_effect=KeyError("x")):
            self.assertEqual(sg.vet("Hi."), ("Hi.", False, False))


class StrictEnvelopeMore(unittest.TestCase):
    """D6: the version is the integer 1 only; ids match whole."""

    def test_more_bad_envelopes(self) -> None:
        for change in ({"v": True}, {"v": "1"}, {"v": 1.5}, {"note_id": "1-1 "},
                       {"note_id": " 1-1"}, {"machine": "m1\n\n"}, {"look_id": "ab\n"}):
            with self.subTest(change=change):
                self.assertIsNone(parse_scene_packet(raw(**change))[0])
        self.assertIsNotNone(parse_scene_packet(raw())[0])


class SubjectSaid(unittest.TestCase):
    """D8 at the seam: the subject word said is the compliment given."""

    def test_cut_after_the_subject_counts_and_before_it_does_not(self) -> None:
        line = "Love the glasses, by the way."
        self.assertTrue(comp.subject_said(line, "glasses", "Nice. Love the glasses, by the"))
        self.assertTrue(comp.subject_said(line, "glasses", "Nice. Love the glasses"))
        self.assertFalse(comp.subject_said(line, "glasses", "Nice. Love the"))
        self.assertFalse(comp.subject_said(line, "glasses", "Nice."))
        self.assertTrue(comp.subject_said("You look sharp today.", "overall_look",
                                          "You look sharp"))


class Registered(unittest.TestCase):
    """This file runs in CI: both r1-sdk lists (run and collect) name it."""

    def test_both_r1_sdk_lists_name_this_file(self) -> None:
        text = (VOICE.parents[1] / ".github" / "workflows" / "quality.yml").read_text(
            encoding="utf-8"
        )
        lists = [line for line in text.splitlines() if "voice-test-shards.py" in line and
                 "--suite r1-sdk" in line]
        self.assertEqual(len(lists), 2)
        for line in lists:
            self.assertIn(" tests.test_r1_lexy_scene_independent_fixed ", line)


if __name__ == "__main__":
    unittest.main()
