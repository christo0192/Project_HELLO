"""M036 S15 (lane A): the fixed re-invite through the REAL livekit-agents 1.6.4.

The bare-python discovery stubs the SDK, so these tests skip there; run them
with the SDK venv (``M036_FIXED_REPLY_SDK_REQUIRED=1`` makes a skip a failure).
They pin what `arm_m036_fixed_reply` + `llm_node` rely on:

1. a real ``ChatContext`` developer message (content is a list, read through
   ``text_content``) is recognised as the newest instruction;
2. the SDK's own inference task accepts the plain-``str`` chunk the fixed
   reply yields: the generated text is the line, byte for byte, and no model
   is called.
Synthetic text only, no audio, no provider.
"""
from __future__ import annotations

import os
import unittest
from unittest.mock import AsyncMock

_REQUIRED = os.environ.get("M036_FIXED_REPLY_SDK_REQUIRED") == "1"


def _real_sdk():
    try:
        import livekit.agents as agents  # noqa: PLC0415
        from livekit.agents import llm  # noqa: PLC0415
        from livekit.agents.voice import generation  # noqa: PLC0415
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(getattr(agents, "__version__", None), str):
        return None  # the test stub
    return {"agents": agents, "llm": llm, "generation": generation}


_SDK = _real_sdk()


def setUpModule():  # noqa: N802
    if _SDK is None:
        if _REQUIRED:
            raise RuntimeError("M036_FIXED_REPLY_SDK_REQUIRED=1 but the real SDK is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")


class TestFixedReplyOnTheRealSdk(unittest.IsolatedAsyncioTestCase):
    def _agent(self):
        import closing  # noqa: PLC0415
        import phone  # noqa: PLC0415
        from tests.test_phone_gate import FakeEventClient  # noqa: PLC0415

        agent = phone.phone_agent_class(_SDK["agents"].Agent)(
            "instructions", client=FakeEventClient(), attempt_id="a1",
            say=AsyncMock(), native_turns=True, turn_mode="toolless",
        )
        agent.authorize_screening()
        agent.set_turn_policy("clarification")
        line = closing.PHONE_QNA_REINVITE_TEXT
        instruction = (
            "Say this to the candidate, in these words, and nothing else. Do NOT "
            "ask a screening question and do NOT add anything:\n" + line
        )
        ctx = _SDK["llm"].ChatContext()
        ctx.add_message(role="system", content="prompt")
        ctx.add_message(role="assistant", content="Thank you. Do")
        ctx.add_message(role="user", content="Sure.")
        ctx.add_message(role="developer", content=instruction)
        return agent, ctx, line, instruction, phone

    async def test_real_developer_message_is_the_newest_instruction(self):
        _agent, ctx, _line, instruction, phone = self._agent()
        self.assertEqual(phone._phone_newest_instruction_text(ctx), instruction)

    async def test_sdk_inference_carries_the_fixed_line_verbatim(self):
        agent, ctx, line, _instruction, _phone = self._agent()
        agent.arm_m036_fixed_reply(line)
        generation = _SDK["generation"]
        task, data = generation.perform_llm_inference(
            node=agent.llm_node, chat_ctx=ctx,
            tool_ctx=_SDK["llm"].ToolContext([]),
            model_settings=_SDK["agents"].ModelSettings(),
        )
        chunks = [chunk async for chunk in data.text_ch if isinstance(chunk, str)]
        self.assertTrue(await task)
        self.assertEqual("".join(chunks), line)
        self.assertEqual(data.generated_text, line)
        self.assertEqual(data.generated_functions, [])
        self.assertIsNone(agent._m036_fixed_reply)


if __name__ == "__main__":
    unittest.main()
