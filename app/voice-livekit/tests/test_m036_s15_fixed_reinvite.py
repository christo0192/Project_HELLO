"""M036 S15 (lane A): the turn re-invite is fixed copy, and "spoken" means spoken.

Evidence (simulator ON smoke, ebe5f4b9 / d7b4b9f8, 2026-11-29): the turn
re-invite was authored as an instruction ("Say this to the candidate, in
these words... Before we wrap up, ..."); in a long call the model ignored it
and asked an invented question, while S15 logged `reinvite_spoken` at
authoring time. Under PHONE_DELIVERED_QNA_CLOSE:

1. the turn re-invite (and the S06 x S15 repeat of the invite) arms the
   agent's fixed reply; `llm_node` streams the line verbatim with NO model
   call, only for a reply whose context ends with the instruction quoting it;
2. `reinvite_scheduled` is logged when it is authored, `reinvite_spoken` only
   when its words actually played (playout proof);
3. after the re-invite plays, the bot waits for the candidate: no goodbye is
   authored or spoken until a candidate turn says they are done.
Synthetic, real coordinator (S15 harness), no providers.
"""
from __future__ import annotations

import asyncio
import os
import types
import unittest
from unittest.mock import AsyncMock, patch

from tests import test_m036_delivered_qna_close as s15
from tests.test_phone_gate import FakeEventClient, _FakeSpeech
import closing as closing_mod
import phone

REINVITE = closing_mod.PHONE_QNA_REINVITE_TEXT
INSTRUCTION = (
    "Say this to the candidate, in these words, and nothing else. Do NOT "
    "ask a screening question and do NOT add anything:\n" + REINVITE
)


class _ModelAgentBase:
    """SDK stand-in whose llm_node records every model call."""

    calls = 0

    def __init__(self, instructions=""):
        self.instructions = instructions

    async def llm_node(self, chat_ctx, tools, model_settings):
        _ModelAgentBase.calls += 1
        yield "MODEL OUTPUT."


def _agent():
    _ModelAgentBase.calls = 0
    agent = phone.phone_agent_class(_ModelAgentBase)(
        "instructions", client=FakeEventClient(), attempt_id="a1",
        say=AsyncMock(), native_turns=True, turn_mode="toolless",
    )
    agent.authorize_screening()
    agent.set_turn_policy("clarification")
    return agent


async def _collect(agent, ctx):
    out = []
    async for chunk in agent.llm_node(ctx, [], types.SimpleNamespace(tool_choice="auto")):
        out.append(chunk if isinstance(chunk, str) else str(chunk))
    return out


def _ctx(*instructions):
    items = [{"role": "system", "content": "prompt"},
             {"role": "assistant", "content": "Thank you. Do"},
             *({"role": "developer", "content": text} for text in instructions),
             {"role": "user", "content": "Sure."}]
    return types.SimpleNamespace(items=items)


class TestFixedReplyLane(unittest.IsolatedAsyncioTestCase):
    async def test_armed_reply_streams_verbatim_without_a_model_call(self):
        agent = _agent()
        agent.arm_m036_fixed_reply(REINVITE)
        self.assertEqual(await _collect(agent, _ctx(INSTRUCTION)), [REINVITE])
        self.assertEqual(_ModelAgentBase.calls, 0)
        self.assertIsNone(agent._m036_fixed_reply, "consumed once")

    async def test_a_reply_for_another_instruction_drops_the_arm_and_uses_the_model(self):
        agent = _agent()
        agent.arm_m036_fixed_reply(REINVITE)
        out = await _collect(agent, _ctx(INSTRUCTION, "Ask the next planned question."))
        self.assertNotIn(REINVITE, out)
        self.assertEqual(_ModelAgentBase.calls, 1)
        self.assertIsNone(agent._m036_fixed_reply, "never leaks to a later reply")

    async def test_unarmed_agent_always_uses_the_model(self):
        agent = _agent()
        await _collect(agent, _ctx(INSTRUCTION))
        self.assertEqual(_ModelAgentBase.calls, 1)

    async def test_preconsent_and_gate_windows_never_take_the_lane(self):
        agent = _agent()
        agent._screening_authorized = False
        agent.arm_m036_fixed_reply(REINVITE)
        self.assertEqual(await _collect(agent, _ctx(INSTRUCTION)), [])
        self.assertEqual(_ModelAgentBase.calls, 0)


class TestTurnReinviteIsFixedCopy(s15._S15Case):
    async def _turn_ctx(self, hooks, text):
        ctx = types.SimpleNamespace(items=[])
        try:
            await hooks["on_native_turn"](text, types.SimpleNamespace(text_content=text), ctx)
        except s15._stop_response():
            return ctx, True
        return ctx, False

    async def _reinvite_turn(self, env=s15.ON):
        agent, session, client, hooks = await self._start(env)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        ctx, stopped = await self._turn_ctx(hooks, "Sure.")
        self.assertFalse(stopped)
        return agent, session, hooks, ctx

    async def test_turn_reinvite_arms_the_fixed_reply_for_its_own_context(self):
        agent, _, hooks, ctx = await self._reinvite_turn()
        self.assertEqual(agent._m036_fixed_reply, REINVITE)
        newest = [i["content"] for i in ctx.items if i["role"] == "developer"][-1]
        self.assertEqual(newest, INSTRUCTION)
        self.assertEqual(phone._phone_newest_instruction_text(ctx), INSTRUCTION)

    async def test_reinvite_is_scheduled_then_spoken_only_on_playout(self):
        agent, session, hooks, _ = await self._reinvite_turn()
        logs = self._invite_logs(hooks)
        self.assertIn("reinvite_scheduled", logs)
        self.assertNotIn("reinvite_spoken", logs, "authored is not spoken")
        await self._deliver(agent, hooks, REINVITE, 2)
        logs = self._invite_logs(hooks)
        self.assertEqual(logs.count("reinvite_spoken"), 1)
        self.assertLess(logs.index("reinvite_spoken"), logs.index("reinvite_delivered"))
        self.assertEqual(self._state_of(agent), "candidate_qna")

    async def test_a_reinvite_cut_before_any_audio_is_not_spoken(self):
        agent, session, hooks, _ = await self._reinvite_turn()
        # Cut before its first frame: no fresh bot text was captured.
        hooks["speech_sequence"][0] = 2
        await agent._on_reply_delivered(True, 2)
        logs = self._invite_logs(hooks)
        self.assertNotIn("reinvite_spoken", logs)
        self.assertNotIn("reinvite_delivered", logs)

    async def test_an_unheard_reinvite_keeps_the_one_reinvite_for_the_next_turn(self):
        # Evidence (final smoke, ebe5f4b9 ON): the candidate was still answering
        # q10 in pieces; the fixed re-invite of the first piece was cancelled
        # before any audio (S04: the candidate resumed), S15 counted it as the
        # re-invite, opened Q&A undelivered, and the invite was never heard.
        agent, session, hooks, _ = await self._reinvite_turn()
        hooks["speech_sequence"][0] = 2
        await agent._on_reply_delivered(True, 2)
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        self.assertIn("reinvite_unheard", self._invite_logs(hooks))
        self.assertFalse(agent._s15_invite["reinvite_used"])
        ctx, stopped = await self._turn_ctx(hooks, "And I have sold Java courses too.")
        self.assertFalse(stopped)
        self.assertEqual(agent._m036_fixed_reply, REINVITE)
        self.assertEqual(phone._phone_newest_instruction_text(ctx), INSTRUCTION)
        await self._deliver(agent, hooks, REINVITE, 3)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        logs = self._invite_logs(hooks)
        self.assertEqual(logs.count("reinvite_spoken"), 1)
        self.assertEqual(logs.count("reinvite_delivered"), 1)

    async def test_unheard_reinvites_are_bounded(self):
        agent, session, hooks, _ = await self._reinvite_turn()
        seq = 2
        for _ in range(closing_mod.REINVITE_UNHEARD_MAX):
            hooks["speech_sequence"][0] = seq
            await agent._on_reply_delivered(True, seq)
            self.assertEqual(self._state_of(agent), "wind_down_pending")
            await self._turn_ctx(hooks, "And I have sold Java courses too.")
            seq += 1
        hooks["speech_sequence"][0] = seq
        await agent._on_reply_delivered(True, seq)
        logs = self._invite_logs(hooks)
        self.assertEqual(logs.count("reinvite_unheard"), closing_mod.REINVITE_UNHEARD_MAX)
        self.assertIn("reinvite_interrupted", logs)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, False)
        self.assertNotIn("reinvite_spoken", logs)

    async def test_a_say_reinvite_cut_before_any_audio_waits_for_the_turn(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(s15.ON)
            recorded_say = session.say

            def say(text, **kwargs):  # barge-in before its first frame
                recorded_say(text, **kwargs)
                return _FakeSpeech(interrupted=True)

            session.say = say
            await self._deliver(agent, hooks, "Great, thanks for sharing that.", 1)
            for _ in range(100):
                if "reinvite_scheduled" in self._invite_logs(hooks) and not agent._s15_tasks:
                    break
                await asyncio.sleep(0.01)
        logs = self._invite_logs(hooks)
        self.assertIn("reinvite_unheard", logs)
        self.assertNotIn("reinvite_spoken", logs)
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        ctx, _ = await self._turn_ctx(hooks, "Okay.")
        self.assertEqual(agent._m036_fixed_reply, REINVITE)

    async def test_after_the_reinvite_the_bot_waits_for_the_answer(self):
        agent, session, hooks, _ = await self._reinvite_turn()
        await self._deliver(agent, hooks, REINVITE, 2)
        await asyncio.sleep(0.2)
        self.assertEqual(session.spoken, [], "nothing spoken over the open floor")
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertNotEqual(agent._turn_policy, "closing")
        out, _ = await self._turn(hooks, "What are the work timings?")
        self.assertIn(s15.ANSWER_MARK, out)
        self.assertNotIn(s15.CLOSE_MARK, out)

    async def test_s15_off_never_arms_the_fixed_reply(self):
        for env in (s15.OFF, s15.MASTER_OFF, s15.CHILD_OFF):
            with self.subTest(env=env):
                agent, _, _, hooks = await self._start(env)
                await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
                await self._turn(hooks, "Sure.")
                self.assertIsNone(agent._m036_fixed_reply)
                await self._stop(hooks)

    async def test_s06_repeat_of_the_invite_is_fixed_copy_too(self):
        env = {**s15.ON, "PHONE_REPEAT_PRESENCE_REPAIR": "on"}
        agent, _, _, hooks = await self._start(env)
        await self._deliver(agent, hooks, s15.INVITE, 1)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        ctx, _ = await self._turn_ctx(hooks, "Sorry, can you repeat that?")
        self.assertIn("qna_invite_repeated", self._invite_logs(hooks))
        self.assertEqual(agent._m036_fixed_reply, REINVITE)
        self.assertEqual(phone._phone_newest_instruction_text(ctx), INSTRUCTION)


if __name__ == "__main__":
    unittest.main()
