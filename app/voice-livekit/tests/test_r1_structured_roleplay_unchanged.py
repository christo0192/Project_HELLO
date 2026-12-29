"""Slice S5: the role-play ("mock call") behaves exactly as before with the structured code present.

Design v3 sections 3.7, 5.1, 8.4 and 9 ("each slice carries its own role-play unchanged test"); owner
rule: the existing role-play R1 must behave exactly as today.

The whole role-play session runs through ``run_r1_session`` on the fakes of ``test_r1_core`` (manual
clock, injected session factory, no model, no network), once per combination of the two opening
switches.  What the candidate hears (every spoken text, in order), the phases the page is told (in
order), the transcript label of each line and the terminal write are compared with a FROZEN
expectation captured from main at the base of this branch (the literal texts below; do not edit them
to make a change pass).  The run must also never construct, import or touch the structured code.

Runs today (before the voice engine slice) and must stay green after it.
"""
from __future__ import annotations

import asyncio
import os
import sys
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parents[1]
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import r1_session  # noqa: E402
from r1_phases import R1Phase, R1PhaseMachine  # noqa: E402
from r1_session import R1Agent, R1Interview, run_r1_session  # noqa: E402
from tests.test_r1_core import (  # noqa: E402
    Clock,
    FakeContext,
    FakeParticipant,
    FakeSession,
    FakeWriter,
    R1TestCase,
    setUpModule,  # noqa: F401 - the structured logger stays quiet in this module too
    tearDownModule,  # noqa: F401
)

STRUCTURED_MODULES = (
    "r1_structured_script", "r1_structured_conductor", "r1_structured_estimate", "r1_structured_lines",
    "r1_structured_prompts", "r1_structured_guard", "r1_structured_held", "r1_structured_left",
    "r1_structured_session",
)
# The two opening switches (design 9.1 S5: "in every combination").
COMBOS = {
    "default": {},
    "sound_check_on_hearing_check": {"R1_OPENING_SOUND_CHECK": "1", "R1_OPENING_NO_HEARING_CHECK": "0"},
    "sound_check_off": {"R1_OPENING_SOUND_CHECK": "0", "R1_OPENING_NO_HEARING_CHECK": "1"},
    "both_off": {"R1_OPENING_SOUND_CHECK": "0", "R1_OPENING_NO_HEARING_CHECK": "0"},
}
# A role-play context exactly as the API sends it today (no interview_mode, no structured block).
ROLEPLAY_CONTEXT = {
    "first_name": "Asha",
    "candidate_identity": "candidate",
    "round_id": "round",
    "attempt_id": "attempt",
    "attempt": {},
    "settings": {},
}

# =================================================================================================
# FROZEN EXPECTATION, captured from main (e0c0565e8 plus the S2 contracts; voice code unchanged) by
# running the scenario below with this module's recorder.  Per combination: the spoken texts in
# order, the phases published to the page in order, the transcript label of each bot row, and the
# terminal write.
# =================================================================================================
EXPECTED: dict[str, dict[str, object]] = {
    'default': {
        'outcome': 'complete',
        'class': 'R1Interview',
        'engine_built': False,
        'published': ['opening', 'icebreaker', 'transition', 'roleplay', 'roleplay_exit', 'wrapup', 'closing', 'ended'],
        'row_phases': ['opening', 'opening', 'transition', 'transition', 'roleplay', 'roleplay_exit', 'closing'],
        'outcomes': ['complete'],
        'terminals': [('complete', {'activated': True})],
        'spoken': [
            "Hi Asha, I'm Lexy, an AI interviewer from Interview Kickstart.",
            "Let's get started. The whole interview takes about thirty minutes. That's a few minutes to get to know you, a mock call of up to twenty minutes, and then time for your questions. To start, could you tell me a bit about yourself, and any sales or customer-facing work you've done?",
            "Thanks, Asha. Next, let's do a mock call. I'll play Ananya Rao from Austin, Texas. She filled in a form on our website about the Data Science course a few days ago. You're the Program Advisor calling her back. You'll have up to twenty minutes. Treat it like a real call. Understand her needs and help her decide to enrol. Use the course details from your preparation guide. I'll stay in character until I say, 'Let's pause the mock call here.' Any questions before we start, or shall we begin?",
            'Hello, Ananya speaking.',
            "I'm sorry, I really have to go now. Thank you for your time.",
            "That's our time, so let's pause the mock call here. It's Lexy again, thanks for that. Before we wrap up, do you have any questions for me about the role or the next steps?",
            'Thank you for your time today, Asha. The hiring team will review your interview and get back to you. You can close this window now. Goodbye.',
        ],
    },
    'sound_check_on_hearing_check': {
        'outcome': 'complete',
        'class': 'R1Interview',
        'engine_built': False,
        'published': ['opening', 'icebreaker', 'transition', 'roleplay', 'roleplay_exit', 'wrapup', 'closing', 'ended'],
        'row_phases': ['opening', 'opening', 'transition', 'transition', 'roleplay', 'roleplay_exit', 'closing'],
        'outcomes': ['complete'],
        'terminals': [('complete', {'activated': True})],
        'spoken': [
            "Hi Asha, I'm Lexy, an AI interviewer from Interview Kickstart. Can you hear me okay?",
            "Lovely, thanks. The whole interview takes about thirty minutes. That's a few minutes to get to know you, a mock call of up to twenty minutes, and then time for your questions. To start, could you tell me a bit about yourself, and any sales or customer-facing work you've done?",
            "Thanks, Asha. Next, let's do a mock call. I'll play Ananya Rao from Austin, Texas. She filled in a form on our website about the Data Science course a few days ago. You're the Program Advisor calling her back. You'll have up to twenty minutes. Treat it like a real call. Understand her needs and help her decide to enrol. Use the course details from your preparation guide. I'll stay in character until I say, 'Let's pause the mock call here.' Any questions before we start, or shall we begin?",
            'Hello, Ananya speaking.',
            "I'm sorry, I really have to go now. Thank you for your time.",
            "That's our time, so let's pause the mock call here. It's Lexy again, thanks for that. Before we wrap up, do you have any questions for me about the role or the next steps?",
            'Thank you for your time today, Asha. The hiring team will review your interview and get back to you. You can close this window now. Goodbye.',
        ],
    },
    'sound_check_off': {
        'outcome': 'complete',
        'class': 'R1Interview',
        'engine_built': False,
        'published': ['opening', 'icebreaker', 'transition', 'roleplay', 'roleplay_exit', 'wrapup', 'closing', 'ended'],
        'row_phases': ['opening', 'transition', 'transition', 'roleplay', 'roleplay_exit', 'closing'],
        'outcomes': ['complete'],
        'terminals': [('complete', {'activated': True})],
        'spoken': [
            "Hi Asha, I'm Lexy, an AI interviewer from Interview Kickstart, and I'll be running your first-round interview for the Sales Program Advisor role. It takes about thirty minutes. We'll spend a few minutes getting to know you, then I'll switch into a mock call of up to twenty minutes where I play a prospective learner, and we'll finish with a couple of minutes for your questions. Let's start: could you walk me through your background, especially any sales or customer-facing work you've done?",
            "Thanks, Asha. Next, let's do a mock call. I'll play Ananya Rao from Austin, Texas. She filled in a form on our website about the Data Science course a few days ago. You're the Program Advisor calling her back. You'll have up to twenty minutes. Treat it like a real call. Understand her needs and help her decide to enrol. Use the course details from your preparation guide. I'll stay in character until I say, 'Let's pause the mock call here.' Any questions before we start, or shall we begin?",
            'Hello, Ananya speaking.',
            "I'm sorry, I really have to go now. Thank you for your time.",
            "That's our time, so let's pause the mock call here. It's Lexy again, thanks for that. Before we wrap up, do you have any questions for me about the role or the next steps?",
            'Thank you for your time today, Asha. The hiring team will review your interview and get back to you. You can close this window now. Goodbye.',
        ],
    },
    'both_off': {
        'outcome': 'complete',
        'class': 'R1Interview',
        'engine_built': False,
        'published': ['opening', 'icebreaker', 'transition', 'roleplay', 'roleplay_exit', 'wrapup', 'closing', 'ended'],
        'row_phases': ['opening', 'transition', 'transition', 'roleplay', 'roleplay_exit', 'closing'],
        'outcomes': ['complete'],
        'terminals': [('complete', {'activated': True})],
        'spoken': [
            "Hi Asha, I'm Lexy, an AI interviewer from Interview Kickstart, and I'll be running your first-round interview for the Sales Program Advisor role. It takes about thirty minutes. We'll spend a few minutes getting to know you, then I'll switch into a mock call of up to twenty minutes where I play a prospective learner, and we'll finish with a couple of minutes for your questions. Let's start: could you walk me through your background, especially any sales or customer-facing work you've done?",
            "Thanks, Asha. Next, let's do a mock call. I'll play Ananya Rao from Austin, Texas. She filled in a form on our website about the Data Science course a few days ago. You're the Program Advisor calling her back. You'll have up to twenty minutes. Treat it like a real call. Understand her needs and help her decide to enrol. Use the course details from your preparation guide. I'll stay in character until I say, 'Let's pause the mock call here.' Any questions before we start, or shall we begin?",
            'Hello, Ananya speaking.',
            "I'm sorry, I really have to go now. Thank you for your time.",
            "That's our time, so let's pause the mock call here. It's Lexy again, thanks for that. Before we wrap up, do you have any questions for me about the role or the next steps?",
            'Thank you for your time today, Asha. The hiring team will review your interview and get back to you. You can close this window now. Goodbye.',
        ],
    },
}


class TestTheRolePlayIsUnchanged(R1TestCase):
    """The whole mock call, PRE_JOIN to complete, as today."""

    # ``spoken_line`` renders a line for this context (the persona, and so the lead's name, is chosen
    # from it), so it must be the context the session is given.
    LINE_CONTEXT = ROLEPLAY_CONTEXT

    async def asyncSetUp(self) -> None:
        self.clock = Clock()
        self.order: list = []
        self.ctx = FakeContext(self.order)
        self.ctx.room.remote_participants["candidate"] = FakeParticipant("candidate")
        self.session = FakeSession(log=self.order)
        self.writer = FakeWriter(self.order)

        async def session_factory(_ctx, _context):
            return self.session

        self.requests: list[str] = []

        async def fetch(room):
            self.requests.append(room)
            return dict(ROLEPLAY_CONTEXT)

        self.session_factory = session_factory
        for patch in (
            mock.patch.object(r1_session, "fetch_context", fetch),
            mock.patch.object(r1_session, "R1TurnWriter", lambda *_a, **_k: self.writer),
            mock.patch.object(r1_session, "R1PhaseMachine", lambda _clock: R1PhaseMachine(self.clock)),
        ):
            patch.start()
            self.addCleanup(patch.stop)

    def _phase(self):
        agent = self.session.agent
        return agent.interview.machine.phase if agent is not None else None

    async def _answers(self) -> None:
        for text in ("I sold courses", "to working professionals", "mostly by phone", "yes that is how I work"):
            await self.answer(text)

    async def run_the_mock_call(self, env: dict[str, str]) -> dict[str, object]:
        """The scenario of ``test_r1_core.TestRunFlow``: opening, icebreaker, brief, role-play to its
        time cap, the exit and wrap-up, "No questions, thanks", the goodbye."""
        with mock.patch.dict(os.environ, env):
            for name in ("R1_OPENING_SOUND_CHECK", "R1_OPENING_NO_HEARING_CHECK"):
                if name not in env:
                    os.environ.pop(name, None)
            task = asyncio.create_task(run_r1_session(self.ctx, session_factory=self.session_factory))
            await self.pass_sound_check()
            await self.until(lambda: self._phase() is R1Phase.ICEBREAKER)
            self.clock.advance(215)
            await self._answers()
            await self.candidate_replies_after("L-TRANSITION", "ready")
            await self.until(lambda: self._phase() is R1Phase.ROLEPLAY)
            await self.until(lambda: self.spoken_and_played("L-PICKUP"))
            self.clock.advance(1201)
            self.final_transcript("let me summarise the offer")
            exit_lines = ("L-WRAP", "L-EXIT-WRAP-TIME")
            await self.until(lambda: any(self.spoken_and_played(line_id) for line_id in exit_lines))
            await self.until(lambda: self._phase() is R1Phase.WRAPUP)
            await self.settle()
            with mock.patch.object(r1_session, "WRAPUP_SETTLE_SECONDS", 0.05):
                self.final_transcript("No questions, thanks")
                outcome = await asyncio.wait_for(task, 10.0)
            interview = self.session.agent.interview
            return {
                "outcome": outcome,
                "class": type(interview).__name__,
                "spoken": list(self.session.spoken),
                "published": [attributes["phase"] for attributes in self.ctx.room.local_participant.attributes],
                "row_phases": [row["phase"] for row in self.bot_rows()],
                "terminals": [(outcome_, dict(kwargs)) for outcome_, kwargs in self.writer.terminals],
                "outcomes": list(self.writer.outcomes),
                "engine_built": interview._engine is not None,
            }

    async def check(self, name: str) -> None:
        for module in STRUCTURED_MODULES:
            sys.modules.pop(module, None)
        observed = await self.run_the_mock_call(COMBOS[name])
        self.assertIn(name, EXPECTED, "no frozen expectation for this combination")
        expected = EXPECTED[name]
        for key in ("outcome", "class", "spoken", "published", "row_phases", "terminals", "outcomes", "engine_built"):
            with self.subTest(combination=name, part=key):
                self.assertEqual(observed[key], expected[key])
        # The role-play never enters a structured phase and never loads the structured code.
        for phase in ("intro", "qualify", "core"):
            self.assertNotIn(phase, observed["published"])
            self.assertNotIn(phase, observed["row_phases"])
        for module in STRUCTURED_MODULES:
            self.assertNotIn(module, sys.modules, f"a role-play session imported {module}")
        self.assertIs(type(self.session.agent.interview), R1Interview)
        self.assertIsInstance(self.session.agent, R1Agent)
        self.assertEqual(len(self.requests), 1)

    async def test_default_switches(self) -> None:
        await self.check("default")

    async def test_sound_check_with_the_hearing_check(self) -> None:
        await self.check("sound_check_on_hearing_check")

    async def test_sound_check_off(self) -> None:
        await self.check("sound_check_off")

    async def test_both_switches_off(self) -> None:
        await self.check("both_off")

    async def test_r5a_a_role_play_session_makes_no_rewording_call(self) -> None:
        """R5-A 7: the mock call builds no structured model client and never loads the prompts."""
        import r1_llm

        built: list[tuple] = []
        real = r1_llm.build_r1_llm

        def spy(*args, **kwargs):
            built.append((args, kwargs))
            return real(*args, **kwargs)

        with mock.patch.object(r1_llm, "build_r1_llm", spy):
            await self.check("default")
        self.assertNotIn("r1_structured_prompts", sys.modules)
        self.assertNotIn("r1_structured_session", sys.modules)


class TestTheRolePlayContextRequestStaysUsable(unittest.IsolatedAsyncioTestCase):
    """Design 3.4: the worker always declares its capability; for a role-play round the API answers
    today's body byte for byte, and the worker must still run it as the mock call."""

    async def test_a_role_play_body_with_no_interview_mode_runs_the_mock_call_class(self) -> None:
        order: list = []
        ctx = FakeContext(order)
        ctx.room.remote_participants["candidate"] = FakeParticipant("candidate")
        session = FakeSession(log=order)
        writer = FakeWriter(order)
        built: list[type] = []
        original_run = R1Interview.run

        async def spy_run(interview: R1Interview) -> str:
            built.append(type(interview))
            return "complete"

        async def fetch(_room):
            return dict(ROLEPLAY_CONTEXT)

        async def factory(_ctx, _context):
            return session

        with mock.patch.object(r1_session, "fetch_context", fetch), \
                mock.patch.object(r1_session, "R1TurnWriter", lambda *_a, **_k: writer), \
                mock.patch.object(R1Interview, "run", spy_run):
            for module in STRUCTURED_MODULES:
                sys.modules.pop(module, None)
            self.assertEqual(await run_r1_session(ctx, session_factory=factory), "complete")
        self.assertIs(R1Interview.run, original_run)
        self.assertEqual(built, [R1Interview])
        for module in STRUCTURED_MODULES:
            self.assertNotIn(module, sys.modules)

    async def test_an_unknown_interview_mode_fails_closed_and_never_runs_the_mock_call(self) -> None:
        # Review minor (rulings): a present interview_mode that is not exactly "structured_v1" fails
        # closed as configuration_failed; only an absent key is the role-play (previous test).
        for mode in ("roleplay", "structured_v2", "", "STRUCTURED_V1", None):
            with self.subTest(mode=mode):
                order: list = []
                ctx = FakeContext(order)
                ctx.room.remote_participants["candidate"] = FakeParticipant("candidate")
                session = FakeSession(log=order)
                writer = FakeWriter(order)
                built: list[type] = []

                async def spy_run(interview: R1Interview) -> str:
                    built.append(type(interview))
                    return "complete"

                async def fetch(_room, mode=mode):
                    return {**ROLEPLAY_CONTEXT, "interview_mode": mode}

                async def factory(_ctx, _context):
                    return session

                with mock.patch.object(r1_session, "fetch_context", fetch), \
                        mock.patch.object(r1_session, "R1TurnWriter", lambda *_a, **_k: writer), \
                        mock.patch.object(R1Interview, "run", spy_run):
                    outcome = await asyncio.wait_for(run_r1_session(ctx, session_factory=factory), 10)
                self.assertEqual(outcome, "configuration_failed")
                self.assertEqual(built, [], "an interview ran (the mock call) for an unknown mode")
                self.assertEqual(session.spoken, [])
                self.assertEqual([t[0] for t in writer.terminals], ["configuration_failed"])


if __name__ == "__main__":
    unittest.main()
