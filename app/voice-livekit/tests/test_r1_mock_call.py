"""Owner 2026-12-04 (R1_MOCK_CALL_WORDING): the R1 interviewer says "mock call", never "role-play".

Every sentence here is invented for the test.  ``Rig`` drives a reply the way the SDK does (the
hook, ``llm_node``), so the last rewrite of the interviewer's model reply is checked on the real
stream path.
"""
from __future__ import annotations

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

import r1_content
import r1_end_intent
import r1_script
import r1_session
import r1_tracker
from r1_guard import GuardContext, guard_text
from r1_prompts import (
    MOCK_CALL_NAME_NOTE,
    START_MARKER,
    TRANSITION_START_NOTE,
    interviewer_reminder,
    select_context,
)
from r1_replies import Reply, llm_messages
from r1_roleplay import RolePlayEngine
from tests.test_r1_core import (
    setUpModule,  # noqa: F401 - unittest runs it: silences the loggers' stdout
    tearDownModule,  # noqa: F401
)
from tests.test_r1_integration import FakeProvider, Rig

ROLE_PLAY_RE = re.compile(r"role.?play", re.IGNORECASE)
OFF = {"R1_MOCK_CALL_WORDING": "0"}
LEAD = ("Pooja Gupta", "Pooja")
# Every older wording flag that picks which text a line id speaks, each at 0 alone.
OLDER_FLAGS = (
    {},
    {"R1_NO_SAY_READY": "0"},
    {"R1_SPOKEN_LINES": "0"},
    {"R1_TRANSITION_REPAIR": "0"},
    {"R1_BRIEF_WORDING_V2": "0"},
    {"R1_AGENDA_W3": "0"},
    {"R1_AGENDA_W4": "0"},
    {"R1_BRIEF_VARIETY": "0"},
    {"R1_TRANSITION_PRESENCE_V2": "0"},
)
PERSONAS = ({}, {"R1_INTERVIEWER_LEXY": "0"}, {"R1_INTERVIEWER_DEX": "0"})
LEARNER_LINE_IDS = (
    "L-PICKUP", "L-PICKUP-V20", "L-TIME-CUE", "L-TIME-UP", "L-REDIRECT-PRICE", "L-REDIRECT-TIME",
    "L-LEARNER-BYE-1", "L-LEARNER-BYE-2", "L-LEARNER-BYE-3", "L-LEARNER-HANGUP",
    "L-LEARNER-YIELD", "L-LEARNER-YIELD-2", "L-LEARNER-YIELD-SORRY", "L-LEARNER-YIELD-SORRY-2",
    "L-FILLER-LEARNER",
)


def every_line_id() -> tuple[str, ...]:
    """Every id a session may be asked to render: the base lines and the "-NR" twins."""
    return (*r1_script.LINES, *r1_script.NO_SAY_READY_TEXTS)


def interview(meet: bool = False):
    rig = Rig()
    if meet:
        rig.interview._meet = SimpleNamespace()
    return rig.interview


def old_render(session, line_id: str) -> str:
    """``render_line`` as revision 65 composed it (before ``mock_call_id``)."""
    spoken = r1_script.active_line_id(line_id)
    if session._meet is not None:
        spoken = r1_script.meet_line_id(spoken)
    spoken = r1_script.say_ready_free_id(spoken)
    return r1_script.line(
        spoken, first_name=session._first_name(), **session.persona.line_values
    )


class TestMockCallWording(unittest.TestCase):
    """The rewrite itself: the exercise's name only, with its article, plural and case."""

    def test_the_names_of_the_exercise(self) -> None:
        cases = {
            "Next, let's do a sales role-play.": "Next, let's do a mock call.",
            "Shall we begin the role-play?": "Shall we begin the mock call?",
            "the role play is short": "the mock call is short",
            "the roleplay is short": "the mock call is short",
            "Role-play first, then questions.": "Mock call first, then questions.",
            "Sales role-play first.": "Mock call first.",
            "two role-plays": "two mock calls",
            "the ROLE-PLAY itself": "the MOCK CALL itself",
        }
        for old, new in cases.items():
            with self.subTest(old=old):
                self.assertEqual(r1_script.mock_call_wording(old), new)

    def test_other_words_are_never_touched(self) -> None:
        for text in (
            "You'll be role-playing a seller.",
            "He was paroled, played well.",
            "The role you'll play is the advisor.",
            "Roles and players.",
            START_MARKER,
            f"Reply with exactly {START_MARKER} and nothing else.",
            "A mock call is fine.",
        ):
            with self.subTest(text=text):
                self.assertEqual(r1_script.mock_call_wording(text), text)


class TestMockCallLines(unittest.TestCase):
    """Every scripted interviewer line says "mock call"; the flag off is revision 65's bytes."""

    def test_every_twin_says_mock_call_and_nothing_else_changed(self) -> None:
        self.assertEqual(len(r1_script.MOCK_CALL_TEXTS), 92)
        sources = {**r1_script.LINES, **r1_script.NO_SAY_READY_TEXTS}
        for source, twin in r1_script.MOCK_CALL_LINES.items():
            text = r1_script.MOCK_CALL_TEXTS[twin]
            with self.subTest(source=source):
                self.assertEqual(twin, f"{source}-MC")
                self.assertIsNotNone(ROLE_PLAY_RE.search(sources[source]))
                self.assertIsNone(ROLE_PLAY_RE.search(text), text)
                self.assertIn("mock call", text.lower())
                self.assertTrue(text.isascii())
                self.assertNotIn("—", text)
                self.assertNotIn(twin, r1_script.MOCK_CALL_LINES)  # nothing chains
                # Only the name changed: the rest of the line, word for word.
                self.assertEqual(
                    re.sub(r"(?i)\bmock calls?\b", "X", text),
                    re.sub(r"(?i)\b(?:sales )?role[- ]?plays?\b", "X", sources[source]),
                )
                self.assertEqual(
                    r1_script.placeholders(twin), r1_script.placeholders(source)
                )
        # No line that never named the exercise has a twin, and no learner line does.
        for line_id in every_line_id():
            if ROLE_PLAY_RE.search(sources[line_id]) is None:
                self.assertNotIn(line_id, r1_script.MOCK_CALL_LINES)
        for line_id in LEARNER_LINE_IDS:
            self.assertNotIn(line_id, r1_script.MOCK_CALL_LINES)

    def test_the_owner_wordings(self) -> None:
        session = interview()
        self.assertTrue(
            session.render_line("L-TRANSITION-BRIDGED").startswith("Next, let's do a mock call.")
        )
        self.assertIn(
            "'Let's pause the mock call here.'", session.render_line("L-TRANSITION-BRIDGED")
        )
        self.assertIn(
            "a mock call of up to twenty minutes", session.render_line("L-OPEN-AGENDA-PLAIN")
        )
        self.assertEqual(
            session.render_line("L-TRANSITION-ASK-PAUSE"), "Shall we begin the mock call?"
        )
        self.assertTrue(session.render_line("L-EXIT").startswith(r1_script.EXIT_CUE_MOCK_CALL))
        self.assertTrue(
            session.render_line("L-EXIT-WRAP-END").startswith(
                "Sure. Let's pause the mock call here. It's Lexy again"
            )
        )
        self.assertEqual(r1_script.EXIT_CUE_MOCK_CALL, "Let's pause the mock call here.")

    def test_every_spoken_line_is_free_of_role_play(self) -> None:
        for env in (*OLDER_FLAGS, *PERSONAS[1:]):
            for meet in (False, True):
                with mock.patch.dict(os.environ, env):
                    session = interview(meet)
                    for line_id in every_line_id():
                        with self.subTest(env=env, meet=meet, line=line_id):
                            self.assertIsNone(
                                ROLE_PLAY_RE.search(session.render_line(line_id))
                            )

    def test_the_engine_asides_say_mock_call_too(self) -> None:
        session = interview()
        engine = session.engine
        for line_id in ("L-ASIDE-COACH", "L-ASIDE-END-2", "L-ASIDE-WRAP", "L-ASIDE-WRAP-AGAIN",
                        "L-ASIDE-EARLY-CLOSE", "L-ASIDE-EARLY-CLOSE-TIME",
                        "L-ASIDE-EARLY-CLOSE-2", "L-ASIDE-HANGUP"):
            with self.subTest(line=line_id):
                text = engine._aside_text(line_id)
                self.assertIsNone(ROLE_PLAY_RE.search(text))
                # What the engine says is what the session warms and quotes.
                self.assertEqual(text, session.render_line(line_id))
        plan = engine._wrap_line_plan("L-ASIDE-WRAP", [])
        self.assertIn("mock call", plan.scripted_text)
        with mock.patch.dict(os.environ, OFF):
            self.assertIn("role-play", engine._aside_text("L-ASIDE-COACH"))
        staged = RolePlayEngine(session.persona, seed="mc-staged", staged=True)
        self.assertIn("role-play", staged._aside_text("L-ASIDE-COACH"))

    def test_the_flag_off_speaks_revision_65_byte_for_byte(self) -> None:
        for env in (*OLDER_FLAGS, *PERSONAS[1:]):
            for meet in (False, True):
                with mock.patch.dict(os.environ, {**env, **OFF}):
                    session = interview(meet)
                    for line_id in every_line_id():
                        with self.subTest(env=env, meet=meet, line=line_id):
                            self.assertEqual(
                                session.render_line(line_id), old_render(session, line_id)
                            )
        with mock.patch.dict(os.environ, OFF):
            session = interview()
            self.assertEqual(
                session.render_line("L-TRANSITION-ASK-PAUSE"), "Shall we begin the role-play?"
            )
            self.assertTrue(session.render_line("L-EXIT").startswith(r1_script.EXIT_CUE))

    def test_the_flag_on_changes_only_the_twinned_lines(self) -> None:
        session = interview()
        for line_id in every_line_id():
            with self.subTest(line=line_id):
                with mock.patch.dict(os.environ, OFF):
                    before = session.render_line(line_id)
                after = session.render_line(line_id)
                self.assertEqual(after, r1_script.mock_call_wording(before))

    def test_each_persona_names_herself_in_the_twins(self) -> None:
        for env, name in zip(PERSONAS, ("Lexy", "Dex", "Christy")):
            with self.subTest(persona=name), mock.patch.dict(os.environ, env):
                self.assertEqual(r1_script.interviewer_name(), name)
                for source, twin in r1_script.MOCK_CALL_LINES.items():
                    self.assertEqual(
                        r1_script.persona_text(twin),
                        r1_script.mock_call_wording(r1_script.persona_text(source)),
                    )

    def test_a_staged_session_keeps_its_texts(self) -> None:
        session = interview()
        session._staged_roleplay = True
        self.assertIn("role-play", session.render_line("L-TRANSITION-ASK-PAUSE"))
        self.assertFalse(session._mock_call_on())

    def test_the_start_question_reading_follows_the_new_wording(self) -> None:
        session = interview()
        # "..., or shall we begin the mock call?" still ends by asking to start.
        self.assertTrue(r1_session.asks_start_last(session.render_line("L-TRANSITION-ASK-3")))
        self.assertTrue(r1_session.asks_start_last(
            "Any other questions, or shall we begin the role-play?"
        ))
        with mock.patch.dict(os.environ, OFF):
            self.assertTrue(r1_session.asks_start_last(session.render_line("L-TRANSITION-ASK-3")))

    def test_the_content_pin_carries_the_twins(self) -> None:
        manifest = r1_content.manifest()
        self.assertEqual(manifest["revision"], 66)
        self.assertEqual(manifest["script"]["mock_call_texts"], r1_script.MOCK_CALL_TEXTS)
        self.assertEqual(manifest["script"]["exit_cue"], "Let's pause the role-play here.")
        self.assertEqual(manifest["script"]["exit_cue_mock_call"], r1_script.EXIT_CUE_MOCK_CALL)
        # The base lines and the "-NR" twins are revision 65's (no existing text changed).
        self.assertEqual(manifest["script"]["lines"], r1_script.LINES)
        self.assertEqual(r1_content.content_identity(True).revision, 64)


class TestPrompts(unittest.TestCase):
    """Her notes call it the mock call; a learner call and the flag off are unchanged."""

    def history(self) -> list[dict]:
        return [
            {"role": "bot", "voice": "interviewer", "phase": "icebreaker", "seq": 1,
             "text": "Tell me about your sales work."},
            {"role": "candidate", "phase": "icebreaker", "seq": 2,
             "text": "I sold gym memberships for two years."},
            {"role": "candidate", "phase": "wrapup", "seq": 3,
             "text": "I liked the role play part."},
        ]

    def test_each_interviewer_note_in_the_new_wording(self) -> None:
        for phase in ("opening", "icebreaker", "transition", "wrapup", "closing"):
            with self.subTest(phase=phase):
                old = interviewer_reminder(phase)
                new = interviewer_reminder(phase, mock_call=True)
                self.assertIsNotNone(ROLE_PLAY_RE.search(old))
                body = new.replace(MOCK_CALL_NAME_NOTE, "")
                self.assertIsNone(ROLE_PLAY_RE.search(body), body)
                self.assertIn("mock call", body)
                named = phase in ("transition", "wrapup", "closing")
                self.assertEqual(MOCK_CALL_NAME_NOTE in new, named)
                # The delivery rider is still the last line.
                self.assertEqual(new.rsplit("\n", 1)[-1], old.rsplit("\n", 1)[-1])
        self.assertIsNone(interviewer_reminder("roleplay_exit", mock_call=True))

    def test_the_start_note_keeps_its_marker(self) -> None:
        note = interviewer_reminder("transition", note=TRANSITION_START_NOTE, mock_call=True)
        self.assertIn(START_MARKER, note)
        self.assertIn("begin the mock call now", note)

    def test_the_icebreaker_plan_note_in_the_new_wording(self) -> None:
        import r1_icebreaker

        note = r1_icebreaker.PLAN_NOTE_HEAD + "\n" + r1_icebreaker.PLAN_NOTE_TAIL
        new = interviewer_reminder("icebreaker", note=note, mock_call=True)
        self.assertIn("hint at the mock call", new)
        self.assertIsNone(ROLE_PLAY_RE.search(new))

    def test_the_wrapup_note_and_the_turns(self) -> None:
        items = self.history()
        new = select_context(items, "wrapup", mock_call=True)
        self.assertEqual(
            new[0]["content"], "The mock call has ended. You are Lexy, the interviewer, again."
        )
        # The candidate's own words are never rewritten.
        self.assertIn("I liked the role play part.", new[-1]["content"])
        self.assertEqual(select_context(items, "wrapup"), select_context(items, "wrapup",
                                                                         mock_call=False))
        self.assertIn("role-play", select_context(items, "wrapup")[0]["content"])

    def test_llm_messages_by_flag_and_voice(self) -> None:
        session = interview()
        history = self.history()
        reply = Reply(phase="transition", candidate_text="How long does it last?")
        on = llm_messages(reply, session.persona, history, mock_call=True)
        off = llm_messages(reply, session.persona, history)
        self.assertEqual(off, llm_messages(reply, session.persona, history, mock_call=False))
        self.assertEqual(on[0], off[0])  # the byte-stable prefix is untouched
        self.assertIn(MOCK_CALL_NAME_NOTE, on[-2]["content"])
        self.assertIn("The mock call brief has been given", on[-2]["content"])
        self.assertIn("The role-play brief has been given", off[-2]["content"])
        self.assertEqual(on[-1], off[-1])  # the candidate's turn as it was said
        # A learner call is never changed.
        plan = session.engine.plan_turn("Hi Pooja, did you fill in a form?", 20)
        learner = Reply(phase="roleplay", candidate_text="Hi Pooja.", plan=plan, r_sec=20)
        self.assertEqual(
            llm_messages(learner, session.persona, history, mock_call=True),
            llm_messages(learner, session.persona, history),
        )

    def test_the_end_intent_prompt(self) -> None:
        on = r1_end_intent.build_end_intent_messages(
            "Can we stop the mock call?", seed="mc", turn=1, mock_call=True
        )
        off = r1_end_intent.build_end_intent_messages(
            "Can we stop the mock call?", seed="mc", turn=1
        )
        self.assertIn(r1_end_intent.END_INTENT_MOCK_CALL_SENTENCE, on[0]["content"])
        self.assertNotIn("mock call", off[0]["content"])
        self.assertEqual(
            off[0]["content"].replace("mean the same.", "mean the same."
                                      + r1_end_intent.END_INTENT_MOCK_CALL_SENTENCE, 1),
            on[0]["content"],
        )
        self.assertEqual(on[1], off[1])

    def test_the_session_sends_the_new_notes_only_while_the_flag_is_on(self) -> None:
        session = interview()
        self.assertTrue(session._mock_call_on())
        with mock.patch.dict(os.environ, OFF):
            self.assertFalse(session._mock_call_on())
        messages = session._end_intent_messages("Can we end the mock call?")
        self.assertIn(r1_end_intent.END_INTENT_MOCK_CALL_SENTENCE, messages[0]["content"])
        with mock.patch.dict(os.environ, OFF):
            messages = session._end_intent_messages("Can we end the mock call?")
        self.assertNotIn(r1_end_intent.END_INTENT_MOCK_CALL_SENTENCE, messages[0]["content"])


class WholeReply(FakeProvider):
    """The model's reply as one chunk (the word-per-chunk fake drops the space after a one-word
    chunk that opens a later sentence, which a real token stream never does)."""

    async def _stream(self, text: str):
        yield SimpleNamespace(delta=SimpleNamespace(content=text), usage=None)


class TestTheLastRewrite(unittest.IsolatedAsyncioTestCase):
    """What Lexy's model reply still says the old way is said as "mock call", after the guard."""

    async def run_reply(self, rig: Rig, reply: Reply, text: str) -> str:
        rig.interview._last_reply = reply
        stream = rig.interview.llm_node_stream(SimpleNamespace(items=[]), WholeReply(text))
        return "".join([chunk async for chunk in stream]).strip()

    async def test_her_reply_is_rewritten_in_every_interviewer_phase(self) -> None:
        for phase in ("icebreaker", "transition", "wrapup", "closing"):
            with self.subTest(phase=phase):
                rig = Rig()
                spoken = await self.run_reply(
                    rig, Reply(phase=phase, candidate_text="How did that go?"),
                    "Thanks for asking. The roleplay helps us see how you sell.",
                )
                self.assertEqual(
                    spoken, "Thanks for asking. The mock call helps us see how you sell."
                )

    async def test_the_flag_off_and_a_staged_session_keep_her_words(self) -> None:
        text = "The role-play helps us see how you sell."
        with mock.patch.dict(os.environ, OFF):
            rig = Rig()
            spoken = await self.run_reply(rig, Reply(phase="wrapup", candidate_text="Hi."), text)
        self.assertEqual(spoken, text)
        rig = Rig()
        rig.interview._staged_roleplay = True
        spoken = await self.run_reply(rig, Reply(phase="wrapup", candidate_text="Hi."), text)
        self.assertEqual(spoken, text)

    async def test_a_learner_reply_is_never_rewritten(self) -> None:
        rig = Rig()
        plan = rig.engine.plan_turn("Hi Pooja, how are you today?", 20)
        reply = Reply(phase="roleplay", candidate_text="Hi Pooja.", plan=plan, r_sec=20)
        with mock.patch.object(
            r1_session, "mock_call_wording", side_effect=AssertionError("rewritten")
        ):
            spoken = await self.run_reply(rig, reply, "I'm good, thanks for calling back.")
        self.assertTrue(spoken)

    async def test_what_is_stored_is_what_she_said_and_the_candidate_text_is_kept(self) -> None:
        rig = Rig()
        await rig.converse("I ran role play sessions for new hires at my last job.",
                           provider=WholeReply("Got it. How did the role-play sessions go?"))
        await rig.flush()
        texts = [str(entry.get("text", "")) for entry in rig.interview._history]
        self.assertIn("I ran role play sessions for new hires at my last job.", texts)
        bot = [entry for entry in rig.interview._history if entry.get("role") == "bot"]
        self.assertTrue(bot)
        self.assertIn("mock call", str(bot[-1].get("text")))
        self.assertIsNone(ROLE_PLAY_RE.search(str(bot[-1].get("text"))))


class TestReaders(unittest.TestCase):
    """The candidate's "mock call" is read wherever "role play" was; "role play" still is."""

    def both(self, template: str) -> tuple[str, str]:
        return template.format("mock call"), template.format("role play")

    def test_brief_and_recap_requests(self) -> None:
        for template in ("Can you explain the {} again?", "What is the {}?",
                         "Could you give me a summary of the {}?",
                         "Just go over the {} again for me."):
            for text in self.both(template):
                with self.subTest(text=text):
                    self.assertTrue(r1_session.is_brief_request(text, wide=True, lead_names=LEAD))
        for text in self.both("Can you explain the {} briefly, in two lines?"):
            self.assertTrue(r1_session.is_short_brief_request(text, lead_names=LEAD))

    def test_questions_about_it(self) -> None:
        for template in ("What happens in the {}?", "How does the {} work?"):
            for text in self.both(template):
                with self.subTest(text=text):
                    self.assertTrue(r1_session.names_the_roleplay(text, LEAD))
        for text in self.both("How long is the {}?"):
            self.assertEqual(r1_session.roleplay_fields(text), ("L-RP-LENGTH",))
        self.assertEqual(
            r1_session.roleplay_fields("How much time is the mock call?"), ("L-RP-LENGTH",)
        )
        for text in self.both("No questions about the {}."):
            self.assertTrue(r1_session.no_questions_about_the_roleplay(text))
        # A job question is still the job's.
        self.assertFalse(r1_session.names_the_roleplay("What are the call targets?", LEAD))

    def test_starts(self) -> None:
        for template in ("Let's start the {}.", "I'm ready for the {}.", "Let's do the {}.",
                         "Okay, let's begin the {}.", "Yes, let's move to the {}."):
            for text in self.both(template):
                with self.subTest(text=text):
                    self.assertTrue(r1_session.is_transition_consent(text))
        for text in ("Let's start the call.", "I'm ready for this call."):
            self.assertTrue(r1_session.is_transition_consent(text))
        for text in ("What is the mock call about?", "Not ready for the mock call yet.",
                     "Let's start the call recording.", "Let's start, I'll call her."):
            with self.subTest(text=text):
                self.assertFalse(r1_session.is_transition_consent(text))
        for text in self.both("Can I ask a question before the {}?"):
            self.assertTrue(r1_session.is_permission_to_ask(text))
        self.assertFalse(r1_session.is_permission_to_ask("Can I ask questions on the call?"))

    def test_an_opening_to_the_learner(self) -> None:
        for text in self.both("Okay, let's start the {}. Hi Pooja."):
            self.assertTrue(r1_session.is_in_role_opening(text, LEAD))
        for text in self.both("Hi Pooja, is this the {}?"):
            self.assertFalse(r1_session.is_in_role_opening(text, LEAD))

    def test_feedback_asks(self) -> None:
        for text in self.both("How was my {}?"):
            self.assertEqual(r1_session.wrapup_ask_kind(text), "feedback")

    def test_end_requests(self) -> None:
        for template in ("Can we end the {}?", "End the {}.", "Let's end this {} for now."):
            for text in self.both(template):
                with self.subTest(text=text):
                    self.assertTrue(r1_tracker.detect_end_request(text))
                    self.assertTrue(r1_tracker.explicit_end_request(text))
        for text in self.both("I want to stop the {}."):
            self.assertTrue(r1_tracker.detect_end_request(text))
        for text in self.both("Let's wrap up the {}."):
            self.assertTrue(r1_tracker.names_exercise(text))
        # (This reader has always taken "role-play" and "roleplay", not "role play".)
        for text in ("Is this a mock call?", "Is this a role-play?"):
            self.assertEqual(r1_tracker.detect_character_break(text), "ai")
        # The sale's own call stays in role.
        self.assertFalse(
            r1_tracker.explicit_end_request("Let's end the call here, I'll email you.")
        )
        self.assertFalse(r1_tracker.names_exercise("The call was good, thank you."))
        for text in ("mock call over", "kill the mock call", "role play over"):
            self.assertTrue(r1_end_intent.prefilter_hit(text))


def rules(text: str, phase: str) -> set[str]:
    return {hit.rule for hit in guard_text(text, GuardContext(phase=phase)).hits}


class TestGuard(unittest.TestCase):
    """The guard reads both wordings of the exit cue and of an announced start."""

    def test_the_exit_cue_in_either_wording_is_never_the_model_s(self) -> None:
        for cue in (r1_script.EXIT_CUE, r1_script.EXIT_CUE_MOCK_CALL):
            for phase in ("roleplay", "wrapup"):
                with self.subTest(cue=cue, phase=phase):
                    self.assertIn("exit_line_imitation", rules(cue, phase))

    def test_an_announced_start_in_either_wording(self) -> None:
        for text in ("Great, let's move into the role-play now.",
                     "Great, let's move into the mock call now."):
            with self.subTest(text=text):
                self.assertIn("roleplay_announcement", rules(text, "icebreaker"))


if __name__ == "__main__":
    unittest.main()
