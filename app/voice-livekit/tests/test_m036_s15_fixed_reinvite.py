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


ACK_INVITE = closing_mod.PHONE_QNA_ACK_INVITE_TEXT
ACK_INVITE_INSTRUCTION = (
    "Say this to the candidate, in these words, and nothing else. Do NOT "
    "ask a screening question and do NOT add anything:\n" + ACK_INVITE
)
REMARK = "That is a wide range of things I covered."
ORDINARY_ACK = "acknowledge it warmly in a few words"


class TestUnheardInviteIsCarriedOnce(TestTurnReinviteIsFixedCopy):
    """Lane A final (review finding 2; smoke2 ebe5f4b9 ON, request 15): Q&A
    opened although the candidate never heard the invite (the re-invite was
    cut before any audio, its unheard allowance spent). Their next remark got
    "Acknowledge it warmly ... If it sounds like they started to ask
    something, invite them" and the model only acknowledged: nobody asked
    them for questions and the line went quiet. Under S15 the FIRST
    non-question reply after such an opening now carries the fixed invite,
    once, as fixed copy."""

    async def _qna_open_unheard(self, *, verdicts=None):
        window, _, _ = s15._qna_window(verdicts or {
            REMARK: s15._qna_verdict("unclear", REMARK),
            "Okay, fine.": s15._qna_verdict("unclear", "Okay, fine."),
        })
        agent, session, _, hooks = await self._start(s15.ON, qna_close_window=window)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        await self._turn_ctx(hooks, "Sure.")
        seq = 2
        for _ in range(closing_mod.REINVITE_UNHEARD_MAX):
            hooks["speech_sequence"][0] = seq
            await agent._on_reply_delivered(True, seq)  # cut before any audio
            await self._turn_ctx(hooks, "And I have sold Java courses too.")
            seq += 1
        hooks["speech_sequence"][0] = seq
        await agent._on_reply_delivered(True, seq)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, False)
        self.assertNotIn("reinvite_spoken", self._invite_logs(hooks))
        agent._m036_fixed_reply = None  # each armed reply is consumed by its own reply
        return agent, session, hooks, seq

    async def test_first_remark_after_an_unheard_invite_gets_the_fixed_invite(self):
        agent, session, hooks, seq = await self._qna_open_unheard()
        ctx, stopped = await self._turn_ctx(hooks, REMARK)
        self.assertFalse(stopped)
        self.assertEqual(agent._m036_fixed_reply, ACK_INVITE)
        self.assertEqual(phone._phone_newest_instruction_text(ctx), ACK_INVITE_INSTRUCTION)
        self.assertNotIn(ORDINARY_ACK, str(ctx.items).lower())
        self.assertIn("qna_invite_carried", self._invite_logs(hooks))
        self.assertNotEqual(agent._turn_policy, "closing")
        self.assertTrue(closing_mod.qna_invite_shape(ACK_INVITE))
        # It plays; the bot then waits for the answer and closes on a decline.
        await self._deliver(agent, hooks, ACK_INVITE, seq + 1)
        await asyncio.sleep(0.05)
        self.assertEqual(session.spoken, [], "nothing spoken over the open floor")
        out, _ = await self._turn(hooks, "No, that's all, thank you.")
        self.assertIn(s15.CLOSE_MARK, out)

    async def test_the_carried_invite_is_used_once(self):
        agent, session, hooks, seq = await self._qna_open_unheard()
        await self._turn_ctx(hooks, REMARK)
        agent._m036_fixed_reply = None  # consumed by its reply
        await self._deliver(agent, hooks, ACK_INVITE, seq + 1, interrupted=True)
        ctx, _ = await self._turn_ctx(hooks, "Okay, fine.")
        self.assertIsNone(agent._m036_fixed_reply)
        self.assertNotIn(ACK_INVITE.lower(), str(ctx.items).lower())
        self.assertEqual(self._invite_logs(hooks).count("qna_invite_carried"), 1)

    async def test_a_bare_yes_after_an_unheard_invite_gets_the_invite_not_go_ahead(self):
        agent, _, hooks, _ = await self._qna_open_unheard()
        ctx, _ = await self._turn_ctx(hooks, "Yeah.")
        self.assertEqual(agent._m036_fixed_reply, REINVITE)
        self.assertEqual(phone._phone_newest_instruction_text(ctx), INSTRUCTION)
        self.assertNotIn(phone.PHONE_QNA_GO_AHEAD_TEXT.lower(), str(ctx.items).lower())
        self.assertIn("qna_invite_carried", self._invite_logs(hooks))

    async def test_a_partly_heard_reinvite_keeps_the_ordinary_acknowledgement(self):
        # d7b4b9f8 final: the re-invite was cut at "... or proc"; its question
        # was heard, so the next remark gets today's acknowledgement.
        window, _, _ = s15._qna_window({REMARK: s15._qna_verdict("unclear", REMARK)})
        agent, _, _, hooks = await self._start(s15.ON, qna_close_window=window)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        await self._turn_ctx(hooks, "Sure.")
        agent._m036_fixed_reply = None  # consumed by its own reply
        await self._deliver(agent, hooks, REINVITE[:-12], 2, interrupted=True)
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, False)
        ctx, _ = await self._turn_ctx(hooks, REMARK)
        self.assertIsNone(agent._m036_fixed_reply)
        self.assertIn(ORDINARY_ACK, str(ctx.items).lower())
        self.assertNotIn("qna_invite_carried", self._invite_logs(hooks))

    async def test_a_delivered_invite_keeps_the_ordinary_acknowledgement(self):
        window, _, _ = s15._qna_window({REMARK: s15._qna_verdict("unclear", REMARK)})
        agent, _, _, hooks = await self._start(s15.ON, qna_close_window=window)
        await self._deliver(agent, hooks, s15.INVITE, 1)
        ctx, _ = await self._turn_ctx(hooks, REMARK)
        self.assertIsNone(agent._m036_fixed_reply)
        self.assertIn(ORDINARY_ACK, str(ctx.items).lower())
        self.assertNotIn("qna_invite_carried", self._invite_logs(hooks))

    async def test_an_early_question_over_an_unheard_invite_is_not_re_invited(self):
        # The candidate already engaged (asked a question): Q&A is not empty.
        window, _, _ = s15._qna_window({
            REMARK: s15._qna_verdict("unclear", REMARK),
            "What are the work timings?": s15._qna_verdict("question", "work timings"),
        })
        agent, _, _, hooks = await self._start(s15.ON, qna_close_window=window)
        await self._deliver(agent, hooks, "Thank you. Do you", 1, interrupted=True)
        await self._turn_ctx(hooks, "What are the work timings?")
        await self._deliver(agent, hooks, "The hiring team will share that.", 2)
        ctx, _ = await self._turn_ctx(hooks, REMARK)
        self.assertIsNone(agent._m036_fixed_reply)
        self.assertNotIn("qna_invite_carried", self._invite_logs(hooks))

    async def test_off_arms_keep_the_ordinary_acknowledgement(self):
        for env in (s15.OFF, s15.MASTER_OFF, s15.CHILD_OFF):
            with self.subTest(env=env):
                window, _, _ = s15._qna_window({REMARK: s15._qna_verdict("unclear", REMARK)})
                agent, _, _, hooks = await self._start(env, qna_close_window=window)
                await self._deliver(agent, hooks, s15.INVITE, 1)
                ctx, _ = await self._turn_ctx(hooks, REMARK)
                self.assertIsNone(agent._m036_fixed_reply)
                self.assertIn(ORDINARY_ACK, str(ctx.items).lower())
                await self._stop(hooks)


PRESENCE = closing_mod.PHONE_QNA_PRESENCE_TEXT
PRESENCE_INVITE = closing_mod.PHONE_QNA_PRESENCE_INVITE_TEXT
#: The ordinary second-remark close instruction (`non_question_close`).
NOTHING_MORE = "the candidate has nothing more to ask"


class TestPresenceCheckInQnaNeverCloses(TestTurnReinviteIsFixedCopy):
    """Lane A final (fresh provider smokes, 385114ef ON, seeds 23 and 31):
    after two answered questions and one acknowledged remark, "Hello Hmm"
    (the candidate checking the line) was judged the second non-question and
    the bot said goodbye at once. Under S15 a presence-only turn in Q&A gets
    "Yes, I'm here" plus the floor, once, as fixed copy, and never closes."""

    async def _qna_after_remark(self, env=s15.ON):
        window, _, _ = s15._qna_window({
            "What are the work timings?": s15._qna_verdict("question", "work timings"),
            REMARK: s15._qna_verdict("unclear", REMARK),
            "Hello Hmm": s15._qna_verdict("unclear", "Hello Hmm"),
            "Hello?": s15._qna_verdict("unclear", "Hello?"),
        })
        agent, session, _, hooks = await self._start(env, qna_close_window=window)
        await self._deliver(agent, hooks, s15.INVITE, 1)
        await self._turn_ctx(hooks, "What are the work timings?")
        await self._deliver(agent, hooks, "The hiring team will share the timings.", 2)
        await self._turn_ctx(hooks, REMARK)  # the one acknowledged remark
        await self._deliver(agent, hooks, "Thanks for sharing that.", 3)
        agent._m036_fixed_reply = None
        return agent, session, hooks

    async def test_hello_after_answers_gets_presence_and_the_floor_not_goodbye(self):
        agent, _, hooks = await self._qna_after_remark()
        ctx, stopped = await self._turn_ctx(hooks, "Hello Hmm")
        self.assertFalse(stopped)
        out = str(ctx.items).lower()
        self.assertNotIn(s15.CLOSE_MARK, out)
        self.assertNotIn(NOTHING_MORE, out)
        self.assertEqual(agent._m036_fixed_reply, PRESENCE)
        self.assertTrue(phone._phone_newest_instruction_text(ctx).endswith(PRESENCE))
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertNotEqual(agent._turn_policy, "closing")
        self.assertIn("qna_presence_answered", self._invite_logs(hooks))
        # Once: a second presence-only turn takes the ordinary routing.
        agent._m036_fixed_reply = None
        await self._deliver(agent, hooks, PRESENCE, 4)
        ctx, _ = await self._turn_ctx(hooks, "Hello?")
        self.assertIsNone(agent._m036_fixed_reply)
        self.assertEqual(self._invite_logs(hooks).count("qna_presence_answered"), 1)

    async def test_off_arms_keep_the_baseline_close(self):
        for env in (s15.OFF, s15.MASTER_OFF, s15.CHILD_OFF):
            with self.subTest(env=env):
                agent, _, hooks = await self._qna_after_remark(env)
                ctx, _ = await self._turn_ctx(hooks, "Hello Hmm")
                self.assertIsNone(agent._m036_fixed_reply)
                self.assertIn(NOTHING_MORE, str(ctx.items).lower())
                await self._stop(hooks)

    async def test_presence_before_any_answer_offers_the_questions_floor(self):
        window, _, _ = s15._qna_window({"Hello Hmm": s15._qna_verdict("unclear", "Hello Hmm")})
        agent, _, _, hooks = await self._start(s15.ON, qna_close_window=window)
        await self._deliver(agent, hooks, s15.INVITE, 1)
        ctx, _ = await self._turn_ctx(hooks, "Hello Hmm")
        self.assertEqual(agent._m036_fixed_reply, PRESENCE_INVITE)
        self.assertNotIn(s15.CLOSE_MARK, str(ctx.items).lower())

    async def test_presence_with_a_question_is_answered_as_a_question(self):
        window, _, _ = s15._qna_window({
            "Hello, what are the timings?": s15._qna_verdict("question", "timings")})
        agent, _, _, hooks = await self._start(s15.ON, qna_close_window=window)
        await self._deliver(agent, hooks, s15.INVITE, 1)
        ctx, _ = await self._turn_ctx(hooks, "Hello, what are the timings?")
        self.assertIsNone(agent._m036_fixed_reply)
        self.assertIn(s15.ANSWER_MARK, str(ctx.items).lower())


class TestReinviteGraceStartsAtTheFailedInvite(TestTurnReinviteIsFixedCopy):
    """The drifted-invite grace counts candidate speech since the FAILED
    INVITE (its documented rule), not since the settle task first ran: a
    speech end between the two was missed under load (Windows tick), so
    `test_fresh_speech_inside_the_grace_hands_the_invite_to_the_turn` failed
    3 of 12 runs and the re-invite could start straight after the candidate."""

    async def test_a_speech_end_right_after_the_failed_invite_yields(self):
        clock = {"now": 100.0}
        speaking = {"value": False, "ended_mono": None}
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.05), \
                patch.object(s15.agent_mod, "_monotonic", lambda: clock["now"]):
            agent, session, _, hooks = await self._start(s15.ON, candidate_speaking=speaking)
            await self._deliver(agent, hooks, "Great, thanks for sharing that.", 1)
            # The candidate's speech ends AFTER the failed invite but before
            # the settle task got to run (the clock moved on in between).
            clock["now"] = 100.5
            speaking["ended_mono"] = 100.5
            clock["now"] = 101.0
            await asyncio.sleep(0.2)
        self.assertEqual(session.spoken, [])
        self.assertIn("reinvite_yielded_to_candidate", self._invite_logs(hooks))


class TestUnheardLogNeedsAnOpenInvite(TestTurnReinviteIsFixedCopy):
    """Review finding 6: an invite already resolved (the turn's 1 s callback
    wait timed out) is never re-opened by a late cut of the say re-invite."""

    async def test_a_late_cut_after_resolution_logs_no_unheard(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(s15.ON)
            release = asyncio.Event()
            recorded_say = session.say

            class _Held(_FakeSpeech):
                async def wait_for_playout(self):
                    await release.wait()

            def say(text, **kwargs):
                recorded_say(text, **kwargs)
                return _Held(interrupted=True)

            session.say = say
            await self._deliver(agent, hooks, "Great, thanks for sharing that.", 1)
            for _ in range(100):
                if "reinvite_scheduled" in self._invite_logs(hooks):
                    break
                await asyncio.sleep(0.01)
            self.assertIn("reinvite_scheduled", self._invite_logs(hooks))
            # Something else resolves the invite while the say is in flight.
            agent._s15_invite["resolved"] = "invite_unresolved_turn"
            release.set()
            for _ in range(100):
                if not agent._s15_tasks:
                    break
                await asyncio.sleep(0.01)
        logs = self._invite_logs(hooks)
        self.assertNotIn("reinvite_unheard", logs)
        self.assertTrue(agent._s15_invite["reinvite_used"])


if __name__ == "__main__":
    unittest.main()
