"""Owner 2026-12-03: natural starts (R1_NATURAL_START), no "say ready" (R1_NO_SAY_READY) and the
wrap-up's "no" opener (R1_WRAPUP_NO_OPENER).

Every sentence here is invented for the test.  ``R1TestCase`` runs the real transition and wrap-up
drivers on the core fakes; ``Rig`` drives a transition reply the way the SDK does (a final, the
hook, ``llm_node``), so the start marker is checked on the real stream path.
"""
from __future__ import annotations

import asyncio
import os
import re
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_script
import r1_session
from r1_phases import R1Phase
from r1_prompts import START_MARKER, TRANSITION_START_NOTE
from r1_replies import EXTRA_FACT_KEYS
from r1_session import R1Interview
from tests.test_r1_core import (
    R1TestCase,
    capture_r1_logs,
    error_types,
    setUpModule,  # noqa: F401 - unittest runs it: silences the loggers' stdout
    tearDownModule,  # noqa: F401
)
from tests.test_r1_integration import IB_ANSWER, TR_Q1_REPLY, Rig, TokenProvider

SAY_READY_RE = re.compile(r"\bsay\W{0,3}ready\b|\bsay\W{0,3}'ready'", re.IGNORECASE)
LEAD = ("Pooja Gupta", "Pooja")
OFF = {"R1_NATURAL_START": "0"}


class TestDetectors(unittest.TestCase):
    """The pure readers (A.1-A.4 and C1)."""

    def test_an_agreeing_yes(self) -> None:
        for text in ("Yes, we can.", "Sure, we can do that.", "Yeah, that's fine, go on.",
                     "Okay, we can.", "Yes, I think so.", "Okay, haan, we can do that."):
            with self.subTest(text=text):
                self.assertTrue(r1_session.is_agreeing_yes(text))
        for text in ("Yes.", "Okay.", "Yes, but one question.", "Yes, wait.", "Yes, not yet.",
                     "Yes, we can?", "Yes, can I ask about the shift?", "Yes, give me a minute.",
                     "We can.", "Yes, after I read my notes."):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_agreeing_yes(text))

    def test_after_an_either_or_question_the_yes_must_name_going_ahead(self) -> None:
        for text in ("Yes, we can.", "Sure, we can do that.", "Yeah, that's fine, go on."):
            with self.subTest(text=text):
                self.assertTrue(r1_session.is_agreeing_yes(text, go=True))
        for text in ("Yes, I think so.", "Yes, that's fine.", "Yes, I can."):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_agreeing_yes(text, go=True))

    def test_no_questions(self) -> None:
        for text in ("No.", "No questions.", "Nope, I'm good.", "Nothing from my side.",
                     "No, I don't.", "No questions, thank you."):
            with self.subTest(text=text):
                self.assertTrue(r1_session.says_no_questions(text))
        for text in ("Not right now.", "Not yet.", "No questions for now.", "Thank you.",
                     "Okay.", "No, but one thing.", "No questions?", "No, wait a second."):
            with self.subTest(text=text):
                self.assertFalse(r1_session.says_no_questions(text))

    def test_an_opening_addressed_to_the_learner(self) -> None:
        for text in (
            "Hi Pooja.",
            "Hello Pooja, this is Arun calling from Interview Kickstart, is this a good time?",
            "Sure, we can. Hello Pooja.",
            "Hello, am I speaking with Pooja?",
            "Hi Puja, Karan here from the academy.",
            "Good morning Pooja, how are you doing today?",
            "Okay, so, hi there Pooja!",
            "Hello Pooja Gupta, Ravi this side.",
        ):
            with self.subTest(text=text):
                self.assertTrue(r1_session.is_in_role_opening(text, LEAD))
        for text in (
            "Hi.",
            "Pooja.",
            "Hi Lexy.",
            "Hi Pooja is the learner, right?",
            "Hi Pooja, wait, what do I say first?",
            "So I just say hi Pooja?",
            "Can I start with hi Pooja and then the course?",
            "Hi Pooja, hold on, give me a minute.",
            "Hi Neha, this is Arun.",
        ):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_in_role_opening(text, LEAD))
        self.assertFalse(r1_session.is_in_role_opening("Hi Pooja.", ()))

    def test_a_turn_about_the_learner_is_not_an_opening_to_her(self) -> None:
        """Review: her name as the subject of a sentence, or "she"/"her", speaks to Lexy."""
        for text in (
            "Hi, Pooja is the customer.",
            "Hello Pooja Gupta is the name, right?",
            "Hello Pooja is who I am calling, okay.",
            "Hey Pooja will pick up now, right?",
            "Hi. Pooja filled a form, what course was it?",
            "Hello Pooja should I call her ma'am?",
            "Hello Pooja, um, has she seen the fee already?",
            "Hi Pooja already knows the price, correct?",
        ):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_in_role_opening(text, LEAD))
        for text in (
            "Hi Pooja, is this a good time to talk?",
            "Hello Pooja, can I take two minutes of your day?",
            "Hi Pooja, did you get a chance to look at the brochure?",
            "Hello Pooja, will you have a few minutes now?",
            "Hi Pooja, um, Sameer this side from the admissions team.",
        ):
            with self.subTest(text=text):
                self.assertTrue(r1_session.is_in_role_opening(text, LEAD))

    def test_a_turn_that_stops_mid_thought_is_no_agreeing_yes(self) -> None:
        for text in ("Okay, I think.", "Yes, I.", "Sure, I guess.", "Okay, let us."):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_agreeing_yes(text))
        self.assertTrue(r1_session.is_agreeing_yes("Yes, I think so."))

    def test_a_start_question_that_ends_by_asking_to_start(self) -> None:
        for text in (
            "Any questions before we start, or shall we begin?",
            "Anything else, or shall we start?",
            "Any other questions, or shall we begin the role-play?",
        ):
            with self.subTest(text=text):
                self.assertTrue(r1_session.asks_start_last(text))
        for text in (
            "Shall we start the role-play now, or do you have another question?",
            "Would you like to begin now, or ask me something first?",
            "Shall we begin the role-play?",
            "Take your time. Tell me when you'd like to begin.",
        ):
            with self.subTest(text=text):
                self.assertFalse(r1_session.asks_start_last(text))

    def test_the_model_reading_is_vetoed_deterministically(self) -> None:
        for text in (
            "Okay, what is the course fee again",
            "Shall we?",
            "Not yet.",
            "I'm not ready.",
            "Give me a minute.",
            "Thirty seconds please.",
            "Give me 30 seconds.",
            "Wait.",
            "Let me check my notes.",
            "Can you repeat that?",
            "Could you explain the brief once more?",
            "Say it in short please.",
        ):
            with self.subTest(text=text):
                self.assertTrue(r1_session.start_vetoed(text, lead_names=LEAD))
        for text in ("Alright then, put me through to her.", "Sounds good, take it away."):
            with self.subTest(text=text):
                self.assertFalse(r1_session.start_vetoed(text, lead_names=LEAD))

    def test_the_wrapup_no_opener(self) -> None:
        for text in ("No, we're goof.", "No, all done here.", "Nope, sorted.", "Um, no, fine.",
                     "No, it was okay, thank you.", "No, that is fine.", "No, everything is clear.",
                     "No, we are sorted."):
            with self.subTest(text=text):
                self.assertTrue(r1_session.is_no_opener_decline(text))
        for text in ("No, is it remote", "No, are there shifts", "No no, was it recorded"):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_no_opener_decline(text))
        for text in (
            "No, but one thing.",
            "No, actually, when will I hear back?",
            "No, actually when will I hear back",
            "No, what about the salary",
            "No, the shift timings.",
            "No, I wanted to know about the training.",
            "No. Can you tell me the next steps",
            "Nobody told me the timings.",
            "Oh no, I forgot one thing.",
            "No, one more question about the role please.",
            "No, xx yy zz ww.",
        ):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_no_opener_decline(text))


class TestStartMarkerFilter(unittest.TestCase):
    """A.4: the marker is cut out of the stream before the guard, whatever the chunking."""

    def run_filter(self, chunks, *, armed=True):
        marker = r1_session._StartMarkerFilter(armed)
        passed = "".join(marker.feed(chunk) for chunk in chunks)
        passed += marker.finish()
        return passed, marker

    def test_the_marker_alone_starts_and_passes_nothing(self) -> None:
        for chunks in (
            [START_MARKER],
            ["[[START_", "ROLEPLAY]]"],
            ["  [", "[START_ROLE", "PLAY]] \n"],
            [START_MARKER, "."],
        ):
            with self.subTest(chunks=chunks):
                passed, marker = self.run_filter(chunks)
                self.assertEqual(passed, "")
                self.assertTrue(marker.started)
        passed, marker = self.run_filter([START_MARKER], armed=False)
        self.assertEqual(passed, "")
        self.assertFalse(marker.started)  # never armed: nothing starts, nothing is said

    def test_a_marker_inside_a_reply_is_cut_and_starts_nothing(self) -> None:
        for chunks in (
            ["Sure. ", "[[START_ROLE", "PLAY]]", " Happy to help."],
            ["Of course", ", go ahead. [["],
        ):
            with self.subTest(chunks=chunks):
                passed, marker = self.run_filter(chunks)
                self.assertNotIn("[[", passed)
                self.assertNotIn("START_ROLEPLAY", passed)
                self.assertFalse(marker.started)

    def test_an_armed_reply_that_opens_with_the_marker_starts_and_says_nothing(self) -> None:
        """Review: words the model adds after the marker are not spoken before a start."""
        for chunks in (
            [START_MARKER, " Of course, go ahead."],
            ["[[START_ROLE", "PLAY]] Great,", " let's begin."],
        ):
            with self.subTest(chunks=chunks):
                passed, marker = self.run_filter(chunks)
                self.assertEqual(passed, "")
                self.assertTrue(marker.started)
                passed, marker = self.run_filter(chunks, armed=False)
                self.assertNotIn("START_ROLEPLAY", passed)
                self.assertNotIn("[[", passed)
                self.assertIn("go ahead" if "go ahead" in "".join(chunks) else "begin", passed)
                self.assertFalse(marker.started)  # never armed: the words are spoken, no start

    def test_a_malformed_marker_starts_nothing_and_says_nothing(self) -> None:
        for chunks in (["[[START_ROLE"], ["[["], ["   "]):
            with self.subTest(chunks=chunks):
                passed, marker = self.run_filter(chunks)
                self.assertEqual(passed, "")
                self.assertFalse(marker.started)

    def test_an_ordinary_reply_passes_untouched(self) -> None:
        passed, marker = self.run_filter(["It's mostly ", "calls with learners."])
        self.assertEqual(passed, "It's mostly calls with learners.")
        self.assertFalse(marker.started or marker.seen)


class TestNoSayReadyLines(unittest.TestCase):
    """A2: no line tells the candidate to say "ready"; each keeps its start-question kind."""

    def interview(self, meet: bool = False) -> R1Interview:
        interview = Rig().interview
        if meet:
            interview._meet = SimpleNamespace()
        return interview

    def test_no_twin_asks_for_the_word(self) -> None:
        self.assertEqual(len(r1_script.NO_SAY_READY_TEXTS), 33)
        for line_id, text in r1_script.NO_SAY_READY_TEXTS.items():
            with self.subTest(line=line_id):
                self.assertIsNone(SAY_READY_RE.search(text), text)
                self.assertNotIn("—", text)
                self.assertTrue(text.isascii())
        for source, twin in r1_script.NO_SAY_READY_LINES.items():
            with self.subTest(source=source):
                self.assertIsNotNone(SAY_READY_RE.search(r1_script.LINES[source]))
                self.assertIn(twin, r1_script.NO_SAY_READY_TEXTS)
                self.assertNotIn(twin, r1_script.NO_SAY_READY_LINES)  # nothing chains

    def test_every_line_the_transition_speaks_is_free_of_the_instruction(self) -> None:
        for meet in (False, True):
            interview = self.interview(meet)
            for line_id in (*r1_session._START_QUESTION_OF_LINE, *interview._warm_order(),
                            "L-PRESENT-TAKE-TIME", "L-TRANSITION-TAKE-TIME"):
                with self.subTest(meet=meet, line=line_id):
                    self.assertIsNone(SAY_READY_RE.search(interview.render_line(line_id)))

    def test_the_owner_approved_wordings(self) -> None:
        interview = self.interview()
        self.assertTrue(
            interview.render_line("L-TRANSITION-BRIDGED").endswith(
                "Any questions before we start, or shall we begin?"
            )
        )
        # Owner 2026-12-04 (R1_MOCK_CALL_WORDING): "the mock call".
        self.assertEqual(
            interview.render_line("L-TRANSITION-ASK-PAUSE"), "Shall we begin the mock call?"
        )
        self.assertEqual(
            interview.render_line("L-TRANSITION-NUDGE"),
            "Take your time. Tell me when you'd like to begin.",
        )
        # The button is real UI: the browser re-ask may name it; the Meet one never does.
        self.assertIn("I'm ready button", interview.render_line("L-TRANSITION-REASK-2"))
        meet = self.interview(meet=True).render_line("L-TRANSITION-REASK-2")
        self.assertNotIn("button", meet)
        self.assertIsNone(SAY_READY_RE.search(meet))

    def test_the_flag_off_speaks_revision_55(self) -> None:
        # Owner 2026-12-04: revision 55's bytes need the mock-call wording off as well.
        with mock.patch.dict(os.environ, {"R1_NO_SAY_READY": "0", "R1_MOCK_CALL_WORDING": "0"}):
            interview = self.interview()
            for line_id in ("L-TRANSITION-NUDGE", "L-TRANSITION-ASK-PAUSE", "L-TRANSITION-REASK",
                            "L-TRANSITION-REASK-2", "L-TRANSITION-BRIDGED"):
                with self.subTest(line=line_id):
                    spoken = r1_script.active_line_id(line_id)
                    self.assertEqual(
                        interview.render_line(line_id),
                        r1_script.line(spoken, **interview.persona.line_values),
                    )
            self.assertEqual(
                interview.render_line("L-TRANSITION-NUDGE"),
                "Whenever you're ready, just say ready.",
            )

    def test_a_staged_session_keeps_its_texts(self) -> None:
        interview = self.interview()
        interview._staged_roleplay = True
        self.assertEqual(
            interview.render_line("L-TRANSITION-NUDGE"), "Whenever you're ready, just say ready."
        )

    def test_the_start_question_kinds_are_unchanged(self) -> None:
        kinds = r1_session._START_QUESTION_OF_LINE
        self.assertEqual(kinds["L-TRANSITION-ASK-PAUSE"], r1_session._YES_NO)
        self.assertEqual(kinds["L-TRANSITION-REASK"], r1_session._YES_NO)
        self.assertEqual(kinds["L-TRANSITION-STEER"], r1_session._YES_NO)
        for line_id in ("L-TRANSITION", "L-TRANSITION-AGAIN", "L-TRANSITION-RECAP",
                        "L-TRANSITION-ASK", "L-TRANSITION-ASK-2", "L-TRANSITION-ASK-3"):
            self.assertEqual(kinds[line_id], r1_session._EITHER_OR)
        for line_id in ("L-TRANSITION-NUDGE", "L-TRANSITION-REASK-2", "L-TRANSITION-TAKE-TIME",
                        "L-PRESENT-TAKE-TIME", "L-TRANSITION-AGAIN-PLAIN", "L-TRANSITION-RECAP-2"):
            self.assertEqual(kinds[line_id], r1_session._SAY_READY)
        # The yes/no twins end on their yes/no question; the either/or ones ask about questions.
        interview = self.interview()
        for line_id, kind in kinds.items():
            text = interview.render_line(line_id)
            with self.subTest(line=line_id):
                if kind == r1_session._YES_NO:
                    self.assertTrue(text.endswith("?"))
                    self.assertNotIn(" or ", text.rsplit(".", 1)[-1])
                elif kind == r1_session._EITHER_OR:
                    tail = text.rsplit(".", 1)[-1]
                    self.assertIn(" or ", tail)
                    self.assertRegex(tail, r"question|ask me|Anything else")
                else:
                    self.assertFalse(text.endswith("?"))


class TestReadingAfterEachLine(unittest.TestCase):
    """A bare yes and a bare no after each start line, with Lexy quiet."""

    def test_yes_and_no_after_every_start_line(self) -> None:
        for line_id, kind in r1_session._START_QUESTION_OF_LINE.items():
            interview = Rig().interview
            interview.machine.transition(R1Phase.TRANSITION)
            interview._start_question = kind
            interview._start_question_line = line_id
            start_last = interview._line_asks_start_last(line_id)
            interview._start_last = start_last
            yes = interview._transition_action("Yes.")
            no = interview._transition_action("No.")
            ready = r1_session._TRANSITION_READY
            with self.subTest(line=line_id, kind=kind):
                if kind == r1_session._YES_NO:
                    self.assertEqual(yes, ready)
                    self.assertNotEqual(no, ready)  # "No." to "Shall we begin?" never starts
                elif kind == r1_session._EITHER_OR and start_last:
                    # Review: "..., or shall we begin?" "Yes." starts; so does "No." (no questions).
                    self.assertEqual(yes, ready)
                    self.assertEqual(no, ready)
                elif kind == r1_session._EITHER_OR:
                    self.assertNotEqual(yes, ready)  # "... or a question first?" "Yes.": a question
                    self.assertEqual(no, ready)  # "no questions": start (owner 2026-12-03)
                else:
                    self.assertNotEqual(yes, ready)
                    self.assertNotEqual(no, ready)
            with mock.patch.dict(os.environ, OFF), self.subTest(line=line_id, flag="off"):
                self.assertNotEqual(interview._transition_action("No."), ready)
                if kind != r1_session._YES_NO:
                    self.assertNotEqual(interview._transition_action("Yes."), ready)

    def test_the_live_brief_and_the_answer_tails_end_by_asking_to_start(self) -> None:
        """Review: which spoken start questions a bare "yes" starts after, as they are rendered."""
        interview = Rig().interview
        for line_id, want in (
            ("L-TRANSITION", True),  # "Any questions before we start, or shall we begin?"
            ("L-TRANSITION-ASK-2", True),  # "Anything else, or shall we start?"
            ("L-TRANSITION-ASK-3", True),
            ("L-TRANSITION-ASK", False),  # "... or do you have another question?"
            ("L-TRANSITION-NUDGE", False),
        ):
            with self.subTest(line=line_id):
                self.assertEqual(interview._line_asks_start_last(line_id), want)
        with mock.patch.dict(os.environ, {"R1_NO_SAY_READY": "0"}):
            # The old brief ends "... Any questions before we start?": a yes there is a question.
            self.assertFalse(interview._line_asks_start_last("L-TRANSITION"))

    def test_nothing_reads_while_lexy_speaks_or_without_a_start_question(self) -> None:
        interview = Rig().interview
        interview.machine.transition(R1Phase.TRANSITION)
        interview._start_question = r1_session._EITHER_OR
        interview._agent_state = "speaking"
        self.assertIsNone(interview._natural_start_reason("No questions."))
        self.assertIsNone(interview._natural_start_reason("Yes, we can."))
        interview._agent_state = "listening"
        interview._start_question = None
        self.assertIsNone(interview._natural_start_reason("No questions."))
        lead = interview.persona.first_name
        # An opening to the learner reads whatever was asked last.
        self.assertEqual(interview._natural_start_reason(f"Hi {lead}."), r1_session.START_IN_ROLE)


class TestTransitionDriver(R1TestCase):
    """The real driver: the new starts end the transition, the vetoes never do."""

    async def start(self, kind=r1_session._EITHER_OR, line_id="L-TRANSITION") -> asyncio.Task:
        self.interview.machine.transition(R1Phase.TRANSITION)
        self.interview._start_question = kind
        self.interview._start_question_line = line_id
        self.agent_state("listening")
        task = asyncio.create_task(self.interview._run_transition())
        self.addCleanup(task.cancel)
        await self.settle()
        return task

    async def test_a_bare_yes_starts_after_a_spoken_start_last_question(self) -> None:
        """Review: the played line decides it ("..., or shall we begin?" against "... or do you
        have another question?"), as it was rendered."""
        ready = r1_session._TRANSITION_READY
        self.interview.machine.transition(R1Phase.TRANSITION)
        await self.interview.say("L-TRANSITION-ASK-2")
        self.agent_state("listening")
        self.assertTrue(self.interview._start_last)
        self.assertEqual(self.interview._natural_start_reason("Yes."), r1_session.START_SHORT_YES)
        self.assertEqual(self.interview._transition_action("Yes."), ready)
        await self.interview.say("L-TRANSITION-ASK")
        self.agent_state("listening")
        self.assertFalse(self.interview._start_last)
        self.assertIsNone(self.interview._natural_start_reason("Yes."))
        self.assertNotEqual(self.interview._transition_action("Yes."), ready)

    def lead(self) -> str:
        return self.interview.persona.first_name

    async def test_no_questions_to_the_brief_starts(self) -> None:
        for text in ("No questions.", "No.", "Nope, I'm good.", "Nothing from my side."):
            with self.subTest(text=text):
                await self.asyncSetUp()
                task = await self.start()
                with capture_r1_logs() as logs:
                    self.assertTrue(await self.answer(text))  # no reply of Lexy's
                    self.assertIsNone(await asyncio.wait_for(task, 10.0))
                self.assertEqual(self.session.spoken[-1], self.spoken_line("L-PICKUP"))
                self.assertNotIn(self.spoken_line("L-TRANSITION-NUDGE"), self.session.spoken)
                self.assertEqual(self.interview._start_reason, r1_session.START_NO_QUESTIONS)
                self.assertIn("r1_transition_start", error_types(logs))
                self.assertEqual(
                    self.interview._repair_facts()["start_reason"], r1_session.START_NO_QUESTIONS
                )

    async def test_with_the_flag_off_no_questions_gets_the_nudge(self) -> None:
        with mock.patch.dict(os.environ, OFF):
            task = await self.start()
            self.assertTrue(await self.answer("No questions."))
            await self.until(lambda: self.spoken_and_played("L-TRANSITION-NUDGE"))
            await self.settle()
            self.assertFalse(task.done())
            self.assertNotIn("start_reason", self.interview._repair_facts())

    async def test_a_no_to_a_yes_no_start_question_never_starts(self) -> None:
        task = await self.start(r1_session._YES_NO, "L-TRANSITION-ASK-PAUSE")
        self.assertTrue(await self.answer("No."))
        await self.settle()
        self.assertFalse(task.done())
        self.assertNotIn(self.spoken_line("L-PICKUP"), self.session.spoken)

    async def test_an_agreeing_yes_starts(self) -> None:
        for kind, line_id, text in (
            (r1_session._YES_NO, "L-TRANSITION-ASK-PAUSE", "Yes, we can."),
            (r1_session._YES_NO, "L-TRANSITION-REASK", "Yes, I think so."),
            (r1_session._EITHER_OR, "L-TRANSITION", "Yes, we can."),
            (r1_session._EITHER_OR, "answer", "Yeah, that's fine, go on."),
            (r1_session._SAY_READY, "L-TRANSITION-NUDGE", "Okay, we can."),
        ):
            with self.subTest(text=text, line=line_id):
                await self.asyncSetUp()
                task = await self.start(kind, line_id)
                self.assertTrue(await self.answer(text))
                self.assertIsNone(await asyncio.wait_for(task, 10.0))
                self.assertEqual(self.session.spoken[-1], self.spoken_line("L-PICKUP"))
                self.assertEqual(self.interview._start_reason, r1_session.START_YES)

    async def test_the_vetoes_never_start(self) -> None:
        for text in (
            "Not yet.",
            "Give me thirty seconds.",
            "Wait, let me check my notes.",
            "Can you repeat that?",
            "Yes, but one question first.",
            "No, but what is the course fee?",
            "Not right now.",
        ):
            with self.subTest(text=text):
                await self.asyncSetUp()
                task = await self.start()
                self.interview._transition_answers = 3  # no model reply needed for the test
                await self.answer(text)
                await self.settle()
                self.assertFalse(task.done(), text)
                self.assertFalse(self.interview._transition_consented)
                self.assertNotIn(self.spoken_line("L-PICKUP"), self.session.spoken)

    async def test_ready_and_the_button_still_start(self) -> None:
        task = await self.start()
        self.final_transcript("Okay, ready.")
        self.assertIsNone(await asyncio.wait_for(task, 10.0))
        self.assertEqual(self.interview._start_reason, r1_session.START_CONSENT)
        self.assertEqual(self.interview._start_by, "spoken")

    async def test_an_opening_to_the_learner_is_her_first_turn(self) -> None:
        text = f"Sure, let us. Hello {self.lead()}, this is Arun from the academy."
        task = await self.start(r1_session._YES_NO, "L-TRANSITION-ASK-PAUSE")
        with capture_r1_logs() as logs:
            self.final_transcript(text)
            self.assertIsNone(await asyncio.wait_for(task, 10.0))
        self.assertNotIn(self.spoken_line("L-PICKUP"), self.session.spoken)
        self.assertIn("r1_transition_in_role_pickup", error_types(logs))
        self.assertEqual(self.interview._start_reason, r1_session.START_IN_ROLE)
        # The run loop enters the role-play next; the SDK commits the opening there, and it is
        # the learner's to answer (no StopResponse, a role-play reply is planned).
        self.interview._enter(R1Phase.ROLEPLAY)
        self.assertFalse(await self.commit_turn(text))
        reply = self.interview._last_reply
        self.assertEqual(reply.phase, "roleplay")
        self.assertIsNotNone(reply.plan)
        await self.flush()
        rows = [row for row in self.writer.saved if row["speaker"] == "candidate"]
        self.assertEqual(rows[-1]["phase"], "roleplay")

    async def test_an_opening_committed_before_the_pickup_gets_the_pickup(self) -> None:
        text = f"Hello {self.lead()}, is this a good time to talk?"
        task = await self.start()
        self.user_state("speaking")
        self.final_transcript(text)
        await self.settle()
        self.assertFalse(task.done())  # the driver waits while the candidate speaks
        self.assertTrue(await self.commit_turn(text))  # committed in the transition: suppressed
        self.user_state("listening")
        self.assertIsNone(await asyncio.wait_for(task, 10.0))
        self.assertEqual(self.session.spoken[-1], self.spoken_line("L-PICKUP"))
        self.assertEqual(self.interview._start_reason, r1_session.START_IN_ROLE)

    async def test_an_opening_said_over_a_scripted_line_gets_the_pickup(self) -> None:
        # The SDK drops a turn spoken over an uninterruptible line: it may never commit, so the
        # learner could never answer it.  The pickup line does.
        task = await self.start()
        self.agent_state("speaking")  # a scripted line is playing (no live, interruptible reply)
        self.final_transcript(f"Hi {self.lead()}, this is Arun.")
        self.agent_state("listening")
        self.assertIsNone(await asyncio.wait_for(task, 10.0))
        self.assertEqual(self.session.spoken[-1], self.spoken_line("L-PICKUP"))
        self.assertEqual(self.interview._start_reason, r1_session.START_IN_ROLE)

    async def test_an_opening_read_only_at_the_commit_gets_the_pickup(self) -> None:
        # The finals never showed the name (the SDK's committed text did): the start is read at
        # the commit, that turn is the transition's, and the pickup line answers it.
        task = await self.start()
        self.final_transcript("Hello there.")
        await self.settle()
        self.assertFalse(task.done())
        self.assertTrue(await self.commit_turn(f"Hello there {self.lead()}, Arun here."))
        self.assertIsNone(await asyncio.wait_for(task, 10.0))
        self.assertEqual(self.session.spoken[-1], self.spoken_line("L-PICKUP"))

    async def test_with_the_flag_off_an_opening_is_not_a_start(self) -> None:
        with mock.patch.dict(os.environ, OFF):
            task = await self.start()
            self.interview._transition_answers = 3
            await self.answer(f"Hi {self.lead()}.")
            await self.settle()
            self.assertFalse(task.done())


class TestModelReading(unittest.IsolatedAsyncioTestCase):
    """A.4 on the real reply path: one model call, a marker that is never spoken or stored."""

    async def rig(self, *replies: str, error=None) -> Rig:
        rig = Rig(provider=TokenProvider(*replies, error=error))
        await rig.interview.say("L-OPEN")
        await rig.converse(IB_ANSWER, provider=TokenProvider(TR_Q1_REPLY))
        rig.interview._enter(R1Phase.TRANSITION)
        await rig.interview._say_brief()
        return rig

    def assert_marker_nowhere(self, rig: Rig, spoken: str | None) -> None:
        self.assertNotIn("START_ROLEPLAY", spoken or "")
        self.assertNotIn("[[", spoken or "")
        for row in rig.writer.saved:
            self.assertNotIn("START_ROLEPLAY", str(row.get("text", "")))
        for entry in rig.interview._history:
            self.assertNotIn("START_ROLEPLAY", str(entry.get("text", "")))

    async def test_a_plain_start_now_is_read_by_the_same_call(self) -> None:
        rig = await self.rig(START_MARKER)
        calls = len(rig.provider.calls)
        with capture_r1_logs() as logs:
            spoken = await rig.converse("Alright then, put me through to her.")
        self.assertEqual(len(rig.provider.calls), calls + 1)  # one call, no second one
        # Owner 2026-12-04 (R1_MOCK_CALL_WORDING): the note as Lexy now reads it, marker intact.
        self.assertIn(
            r1_script.mock_call_wording(TRANSITION_START_NOTE),
            "\n".join(m["content"] for m in rig.last_messages()),
        )
        self.assertEqual(spoken, rig.interview.render_line("L-PICKUP-BRIDGE"))
        self.assertTrue(rig.interview._transition_consented)
        self.assertEqual(rig.interview._start_reason, r1_session.START_MODEL)
        self.assertIn("r1_transition_start", error_types(logs))
        await rig.flush()
        self.assert_marker_nowhere(rig, spoken)

    async def test_a_split_marker_still_starts(self) -> None:
        class Split(TokenProvider):
            async def _stream(self, text):
                for chunk in ("[[START", "_ROLE", "PLAY]]"):
                    yield SimpleNamespace(delta=SimpleNamespace(content=chunk), usage=None)

        rig = await self.rig()
        spoken = await rig.converse("Okay then, take it away.", provider=Split())
        self.assertTrue(rig.interview._transition_consented)
        self.assert_marker_nowhere(rig, spoken)

    async def test_a_vetoed_turn_never_starts_and_never_hears_the_marker(self) -> None:
        for text in ("Give me a minute.", "What does the advisor earn?", "Not yet, sorry."):
            with self.subTest(text=text):
                rig = await self.rig(START_MARKER)
                spoken = await rig.converse(text)
                self.assertFalse(rig.interview._transition_consented)
                if rig.provider.calls:
                    blob = "\n".join(m["content"] for m in rig.last_messages())
                    self.assertNotIn(TRANSITION_START_NOTE, blob)
                    self.assertNotIn(r1_script.mock_call_wording(TRANSITION_START_NOTE), blob)
                await rig.flush()
                self.assert_marker_nowhere(rig, spoken)

    async def test_a_marker_inside_an_answer_is_cut_and_starts_nothing(self) -> None:
        rig = await self.rig(f"It's mostly calls with learners. {START_MARKER}")
        spoken = await rig.converse("Okay, and the team itself is remote, I believe.")
        self.assertFalse(rig.interview._transition_consented)
        self.assertTrue(spoken.startswith("It's mostly calls with learners."))
        await rig.flush()
        self.assert_marker_nowhere(rig, spoken)

    async def test_a_malformed_marker_or_an_error_starts_nothing(self) -> None:
        rig = await self.rig("[[START_ROLE")
        spoken = await rig.converse("Alright then, put me through to her.")
        self.assertFalse(rig.interview._transition_consented)
        self.assert_marker_nowhere(rig, spoken)
        rig = await self.rig(error=RuntimeError("model down"))
        spoken = await rig.converse("Alright then, put me through to her.")
        self.assertFalse(rig.interview._transition_consented)
        self.assert_marker_nowhere(rig, spoken)

    async def test_the_flag_off_sends_no_note_and_reads_nothing(self) -> None:
        with mock.patch.dict(os.environ, OFF):
            rig = await self.rig("Sure.")
            await rig.converse("Alright then, put me through to her.")
            blob = "\n".join(m["content"] for m in rig.last_messages())
            self.assertNotIn(START_MARKER, blob)
            reply = rig.interview._last_reply
            self.assertFalse(reply.start_filter or reply.start_armed)

    def test_the_fact_key_is_allowed(self) -> None:
        self.assertIn("start_reason", EXTRA_FACT_KEYS)


class TestWrapupNoOpener(R1TestCase):
    """C1: a short "no" turn that asks nothing ends the wrap-up after the first question."""

    def enter_wrapup(self) -> None:
        self.interview.machine.transition(R1Phase.TRANSITION)
        self.interview.machine.transition(R1Phase.ROLEPLAY)
        self.interview._end_roleplay()
        self.interview.machine.transition(R1Phase.WRAPUP)

    async def test_a_no_with_unknown_words_closes(self) -> None:
        self.enter_wrapup()
        with mock.patch.object(r1_session, "WRAPUP_SETTLE_SECONDS", 0.05):
            task = asyncio.create_task(self.interview._run_wrapup())
            await self.settle()
            self.assertTrue(await self.answer("No, we're goof."))  # no model reply
            self.assertIsNone(await asyncio.wait_for(task, 10.0))
        self.assertTrue(self.interview.reply_suppressed("No, we're goof."))

    async def test_a_no_that_asks_is_still_answered(self) -> None:
        self.enter_wrapup()
        for text in ("No, but one thing, what are the working days?",
                     "No, actually, when will I hear back?"):
            with self.subTest(text=text):
                self.assertFalse(self.interview._wrapup_declined(text))
        # A question that is no next-steps or feedback ask is the model's to answer.
        self.assertFalse(
            self.interview.reply_suppressed("No, but one thing, what are the working days?")
        )

    async def test_the_flag_off_keeps_the_allowlist(self) -> None:
        self.enter_wrapup()
        with mock.patch.dict(os.environ, {"R1_WRAPUP_NO_OPENER": "0"}):
            self.assertFalse(self.interview.reply_suppressed("No, we're goof."))
        self.assertTrue(self.interview.reply_suppressed("No, we're goof."))


if __name__ == "__main__":
    unittest.main()
