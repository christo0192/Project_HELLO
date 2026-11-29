"""M036 lane H: a fixed-copy turn instruction comes AFTER the candidate's line.

Evidence (115-call provider replay, seed 17, bundle ON): the coordinator adds
its per-turn instruction inside the user-turn hook, before the SDK appends
the candidate's line, so the request ended ``[..., instruction, candidate]``.
With a "Say this, in these words" instruction in that place the model followed
it in 24 of 29 requests; with the instruction last, in 88 of 89. The misses
were real: bbca7083 answered the S07 pay repair with "Do you have any
questions for me?" in the middle of the plan, and dd2d5b18 jumped to the
notice question instead of repeating the pay question.

Only the S06 / S07 / S13 fixed-copy instructions are moved, each registered
from that slice's own branch, so with the master or the child off every
request is byte-identical to before. Synthetic text only.
"""

from __future__ import annotations

import os
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from tests import test_m036_essential_repair as s07
from tests import test_m036_general_followups as s13
from tests import test_m036_repeat_presence as s06
from tests.test_phone_gate import _ATTEMPT_ID, FakeEventClient

import agent as agent_mod
import phone


class _Ctx:
    """A minimal SDK-like chat context: ``items`` plus ``copy()``."""

    def __init__(self, items):
        self.items = list(items)

    def copy(self):
        return _Ctx(self.items)


def _msg(role, content):
    return {"role": role, "content": content}


SYSTEM = _msg("system", "WHO YOU ARE: a recruiter. (static prompt)")
ASKED = _msg("assistant", "What annual CTC are you expecting for this role?")
REPAIR = (agent_mod.PHONE_ESSENTIAL_REPAIR_INSTRUCTION
          + "Sorry, I didn't quite catch that. What annual CTC are you expecting for this role?")
LINE = _msg("user", "I don't have that information to add.")


class TestFixedCopyAfterReply(unittest.TestCase):
    def test_the_replay_layout_puts_the_instruction_after_the_candidates_line(self):
        held = _msg("developer", REPAIR)
        ctx = _Ctx([SYSTEM, ASKED, held, LINE])
        out = phone.phone_m036_fixed_copy_after_reply(ctx, REPAIR)
        self.assertIsNot(out, ctx)
        self.assertEqual(out.items, [SYSTEM, ASKED, LINE, held])
        # The durable context is never edited, and no item is added or changed.
        self.assertEqual(ctx.items, [SYSTEM, ASKED, held, LINE])
        self.assertIs(out.items[2], LINE)
        self.assertIs(out.items[3], held)

    def test_nothing_changes_without_the_registered_instruction(self):
        held = _msg("developer", REPAIR)
        for registered in (None, "", REPAIR + " ", "Some other instruction."):
            with self.subTest(registered=registered):
                ctx = _Ctx([SYSTEM, ASKED, held, LINE])
                self.assertIs(phone.phone_m036_fixed_copy_after_reply(ctx, registered), ctx)

    def test_nothing_changes_unless_the_last_two_items_are_instruction_then_line(self):
        held = _msg("developer", REPAIR)
        layouts = (
            [SYSTEM, ASKED, LINE, held],                   # already last
            [SYSTEM, held, ASKED, LINE],                   # not next to the line
            [SYSTEM, ASKED, held, _msg("assistant", "x")],  # no candidate line last
            [held, LINE][-1:],                             # one item
        )
        for items in layouts:
            with self.subTest(items=[i["role"] for i in items]):
                ctx = _Ctx(items)
                self.assertIs(phone.phone_m036_fixed_copy_after_reply(ctx, REPAIR), ctx)

    def test_a_system_role_and_an_sdk_message_object_are_read_too(self):
        class Message:
            def __init__(self, role, text):
                self.role, self.content = role, [text]

        held, line = Message("system", REPAIR), Message("user", LINE["content"])
        ctx = _Ctx([SYSTEM, held, line])
        out = phone.phone_m036_fixed_copy_after_reply(ctx, REPAIR)
        self.assertEqual(out.items, [SYSTEM, line, held])


class TestLlmNodeOrder(unittest.IsolatedAsyncioTestCase):
    """The real phone ``llm_node`` sends the reordered context, once."""

    @staticmethod
    def _settings():
        from dataclasses import dataclass

        @dataclass
        class Settings:
            tool_choice: str = "auto"
        return Settings()

    def _agent(self, seen):
        class Base:
            def __init__(self, instructions=""):
                self.instructions = instructions

            async def llm_node(self, chat_ctx, tools, model_settings):
                seen.append(list(chat_ctx.items))

                async def gen():
                    yield "Sorry, I didn't quite catch that."
                return gen()

        agent = phone.phone_agent_class(Base)(
            "instructions", client=FakeEventClient(), attempt_id=_ATTEMPT_ID,
            say=AsyncMock(), native_turns=True, on_user_turn=lambda *a, **k: None,
            turn_mode="toolless",
        )
        agent.authorize_screening()
        agent.set_turn_policy("clarification")
        return agent

    async def _run(self, agent, ctx):
        with patch.object(phone, "_log", MagicMock()):
            return [c async for c in agent.llm_node(ctx, [], self._settings())]

    async def test_a_registered_fixed_copy_is_sent_last_and_consumed(self):
        seen = []
        agent = self._agent(seen)
        held = _msg("developer", REPAIR)
        agent._m036_fixed_copy_last = REPAIR
        await self._run(agent, _Ctx([SYSTEM, ASKED, held, LINE]))
        roles = [i["role"] for i in seen[0]]
        self.assertEqual(roles[-2], "user")
        self.assertIn(roles[-1], {"developer", "system"})
        self.assertEqual(seen[0][-1]["content"], REPAIR)
        self.assertIsNone(agent._m036_fixed_copy_last)

    async def test_without_a_registration_the_request_keeps_its_order(self):
        seen = []
        agent = self._agent(seen)
        held = _msg("developer", REPAIR)
        await self._run(agent, _Ctx([SYSTEM, ASKED, held, LINE]))
        self.assertIn(seen[0][-2]["role"], {"developer", "system"})
        self.assertEqual(seen[0][-1]["role"], "user")
        self.assertEqual(seen[0][-1]["content"], LINE["content"])


class _MarkMixin:
    """Records the agent's registered fixed copy after every candidate turn."""

    async def coordinator(self, **kwargs):
        result = await super().coordinator(**kwargs)
        self._agent = result[0]
        self.marks = []
        return result

    async def turn(self, hooks, text):
        context = await super().turn(hooks, text)
        self.marks.append(getattr(self._agent, "_m036_fixed_copy_last", None))
        return context


class TestS07RegistersItsRepair(_MarkMixin, s07._S07Coordinator):
    def _marks(self, profile, turns):
        async def scenario(clock):
            await self.run_turns(clock, turns)
            return list(self.marks)
        return self.run_virtual(scenario, profile)

    def test_the_pay_repair_is_registered_only_when_s07_is_on(self):
        turns = [s07.UNRELATED, "Thirty days."]
        on = self._marks(s07.ON, turns)
        self.assertTrue(on[0].startswith(agent_mod.PHONE_ESSENTIAL_REPAIR_INSTRUCTION), on)
        self.assertTrue(on[0].endswith(s07.NOTICE_LINE))
        for profile in (s07.OFF, s07.MASTER_OFF, s07.CHILD_OFF, s07.PREREQ_OFF):
            with self.subTest(profile=profile):
                self.assertEqual(self._marks(profile, turns), [None, None])


class TestS13RegistersItsFollowup(_MarkMixin, s13._S13Coordinator):
    def _marks(self, profile, turns, **kwargs):
        async def scenario(clock):
            await self.run_turns(clock, turns, **kwargs)
            return list(self.marks)
        return self.run_virtual(scenario, profile)

    def test_the_followup_is_registered_only_when_s13_is_on(self):
        turns = ["I used to handle around 120 calls daily.", "About three hours."]
        on = self._marks(s13.ON, turns)
        self.assertTrue(on[0].startswith(agent_mod.PHONE_GENERAL_FOLLOWUP_INSTRUCTION), on)
        for profile in (s13.OFF, s13.MASTER_OFF, s13.CHILD_OFF):
            with self.subTest(profile=profile):
                self.assertEqual(self._marks(profile, turns), [None, None])


class TestS06RegistersItsRepeat(_MarkMixin, s06._S06Coordinator):
    def _marks(self, profile, turns):
        async def scenario(clock):
            await self.schedule(clock, turns)
            return list(self.marks)
        return self.run_virtual(scenario, profile)

    def test_the_repeat_line_is_registered_only_when_s06_is_on(self):
        on = self._marks(s06.ON, ["Repeat the question again"])
        self.assertTrue(on[0].startswith(agent_mod.PHONE_REPEAT_PRESENCE_INSTRUCTION), on)
        for profile in (s06.OFF, s06.MASTER_OFF, s06.CHILD_OFF):
            with self.subTest(profile=profile):
                self.assertEqual(self._marks(profile, ["Repeat the question again"]), [None])


if __name__ == "__main__":
    unittest.main()
