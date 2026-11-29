"""M036 integration: S15's invite recovery wired to S02's owner and S14's tail.

S15 re-invites ONCE when its "any questions?" invite did not play as heard.
In the bundle S02 owns every recovery output (`RecoveryController.active`)
and S14's tail recovery takes over the shared watchdog slot. These tests
drive the real coordinator (S15's harness, synthetic, no providers) and pin:

1. a say-based re-invite yields while an S02/S14 episode owns the output and
   keeps its allowance (the next turn or the silence ladder resolves it);
2. the settle path waits for the slot to go idle even when S14's tail task
   replaces the monitor in that slot (never two speakers);
3. S14's tail fallback in an invite/Q&A/closing phase uses S15's wording rule
   (no screening re-ask prefix), as the first-audio fallback already does;
4. with S02 off (S15 alone) the reviewed S15 settle path is unchanged.
"""
from __future__ import annotations

import asyncio
import functools
import inspect
import unittest
from unittest.mock import patch

from tests import test_m036_delivered_qna_close as s15
import agent as agent_mod
import closing as closing_mod
import phone

S02_S14 = {"PHONE_WATCHDOG_SPEECH_PAUSE": "on", "PHONE_STREAMED_TAIL_RECOVERY": "on"}
ON = {**s15.ON, **S02_S14}
S15_ALONE = {**s15.ON, "PHONE_WATCHDOG_SPEECH_PAUSE": "off",
             "PHONE_STREAMED_TAIL_RECOVERY": "off"}
DRIFTED = "Great, thanks for sharing that."


def _closure(agent, name):
    return inspect.getclosurevars(agent._on_reply_expected).nonlocals[name]


class TestReinviteYieldsToRecoveryOwner(s15._S15Case):
    async def test_reinvite_yields_while_an_s02_episode_owns_the_output(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(ON)
            controller = _closure(agent, "m036_recovery")
            self.assertTrue(controller.enabled)
            token = controller.arm(7, rearm=False)
            episode = controller.fire(token, generation=7, exchange=1, revision=1,
                                      snapshot={"phase": "wind_down"}, cause="no_first_audio")
            self.assertIs(controller.active, episode)
            await self._deliver(agent, hooks, DRIFTED, 1)
            self.assertIn("invite_drifted", self._invite_logs(hooks))
            await asyncio.sleep(0.2)
        self.assertEqual(session.spoken, [], "no re-invite over the recovery owner")
        self.assertIn("reinvite_yielded_to_recovery", self._invite_logs(hooks))
        self.assertNotIn("reinvite_spoken", self._invite_logs(hooks))
        self.assertNotIn("reinvite_scheduled", self._invite_logs(hooks))
        self.assertEqual(self._state_of(agent), "wind_down_pending")
        self.assertFalse(agent._s15_invite["reinvite_used"], "allowance kept")
        self.assertEqual(agent._s15_tasks, set())
        # The episode ends without speaking; the candidate's next turn then
        # owns the invite and still gets the ONE re-invite.
        controller.release(token)
        self.assertIsNone(controller.active)
        out, _ = await self._turn(hooks, "Sure.")
        self.assertIn(s15.REINVITE.lower(), out)
        self.assertEqual(self._invite_logs(hooks).count("reinvite_scheduled"), 1)
        # Lane A: authored is not spoken; it is logged once its words played.
        self.assertNotIn("reinvite_spoken", self._invite_logs(hooks))
        await self._deliver(agent, hooks, s15.REINVITE, 2)
        self.assertEqual(self._invite_logs(hooks).count("reinvite_spoken"), 1)

    async def test_without_an_episode_the_reinvite_still_speaks(self):
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(ON)
            await self._deliver(agent, hooks, DRIFTED, 1)
            for _ in range(100):
                if self._state_of(agent) != "wind_down_pending":
                    break
                await asyncio.sleep(0.01)
        self.assertEqual(session.spoken, [s15.REINVITE])
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        self.assertNotIn("reinvite_yielded_to_recovery", self._invite_logs(hooks))


class TestSettleWaitsForTheSharedSlot(s15._S15Case):
    async def _chain(self, env):
        """Monitor task T1 in the slot; when it ends, S14's tail task T2
        replaces it and later speaks the owed invite as a newer handle."""
        with patch.object(closing_mod, "REINVITE_SETTLE_SEC", 0.01):
            agent, session, _, hooks = await self._start(env)
            slot = _closure(agent, "speech_watchdog_task")
            spoken_by_tail = []

            async def tail_recovery():
                await asyncio.sleep(0.3)
                hooks["speech_sequence"][0] = 2
                spoken_by_tail.append(s15.INVITE)

            async def monitor():
                await asyncio.sleep(0.1)
                slot[0] = asyncio.ensure_future(tail_recovery())

            slot[0] = asyncio.ensure_future(monitor())
            await self._deliver(agent, hooks, DRIFTED, 1)
            await asyncio.sleep(0.6)
            reinvites = list(session.spoken)
            if spoken_by_tail:
                await self._deliver(agent, hooks, s15.INVITE, 2)
        return agent, hooks, reinvites, spoken_by_tail

    async def test_reinvite_waits_for_the_tail_task_that_took_the_slot(self):
        agent, hooks, reinvites, tail = await self._chain(ON)
        self.assertEqual(tail, [s15.INVITE])
        self.assertEqual(reinvites, [], "the tail's newer handle owns the invite")
        self.assertEqual(self._state_of(agent), "candidate_qna")
        self.assertIs(agent._closing_state_machine.invite_delivered, True)
        self.assertNotIn("reinvite_spoken", self._invite_logs(hooks))
        self.assertNotIn("reinvite_scheduled", self._invite_logs(hooks))
        self.assertEqual(agent._s15_tasks, set())

    async def test_s15_alone_keeps_its_reviewed_single_wait(self):
        # S02 off: S14 cannot recover (owner disabled), so the slot never
        # changes hands in production; the reviewed single wait is kept.
        agent, hooks, reinvites, _tail = await self._chain(S15_ALONE)
        self.assertEqual(reinvites, [s15.REINVITE])


class TestTailFallbackOverTheInvite(s15._S15Case):
    """Behavioural: the invite's streamed tail is vetoed after its prefix
    played; S14 owes the invite once. A previous identical fallback would get
    a screening re-ask prefix at baseline; with S15 on it never does."""

    async def _tail_over_invite(self, env):
        from tests.test_m036_streamed_tail_recovery import _Prefix
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            agent, session, _, hooks = await self._start(env)
        await agent._on_reply_expected()
        generation = agent._expected_reply_generation_snapshot()
        snapshot = dict(agent._endpointing_reply_snapshot)
        self.assertEqual(snapshot.get("phase"), "wind_down")
        expected = phone.phone_recovery_fallback(snapshot, prefix_released=True)
        # The same line was the last fallback spoken: baseline varies it.
        _closure(agent, "last_fallback_text").update(text=expected, repeats=0)
        original_say = session.say

        def say(text, **kwargs):
            result = original_say(text, **kwargs)
            asyncio.get_running_loop().call_later(0.05, hooks["speech_first_audio"].set)
            return result
        session.say = say
        prefix = _Prefix()
        hooks["reply_handle"][0] = prefix
        hooks["reply_started"].set()
        agent._on_tts_first_frame(generation, agent_mod._monotonic(), agent_mod.time.time())
        agent._on_streamed_tail_truncated({
            "reason": "premature_closing", "action": "ask_owed", "generation": generation,
            "leg": id(agent), "prefix_chars": 16,
        })
        await asyncio.sleep(0.1)
        prefix.finish()
        for _ in range(80):
            if session.spoken:
                break
            await asyncio.sleep(0.05)
        await asyncio.sleep(0.1)
        return expected, list(session.spoken), agent._m036_tail_state

    async def test_tail_ask_over_the_invite_has_no_reask_prefix(self):
        expected, spoken, tail = await self._tail_over_invite(ON)
        self.assertEqual([r["exit"] for r in tail["records"]], ["fallback_spoken"])
        self.assertEqual(spoken, [" ".join(expected.split())])
        for prefix in phone.PHONE_REASK_VARIATION_PREFIXES:
            self.assertFalse(spoken[0].startswith(prefix))

    async def test_without_s15_the_tail_keeps_its_baseline_variation(self):
        env = {**ON, s15.FLAG: "off"}
        expected, spoken, tail = await self._tail_over_invite(env)
        self.assertEqual([r["exit"] for r in tail["records"]], ["fallback_spoken"])
        self.assertEqual(spoken, [phone.phone_vary_repeated_fallback(expected, expected, 0)])


class TestTailFallbackWordingInClosingPhases(unittest.TestCase):
    """Source pin: S14's tail fallback applies S15's no-prefix rule exactly
    like the first-audio fallback (the same helper, the same phases, the
    same spoken-line memory), and only when S15 is on."""

    def test_tail_fallback_uses_the_s15_rule(self):
        src = inspect.getsource(agent_mod._run_native_phone_screening)
        tail = src[src.index("async def _m036_tail_recover"):]
        tail = tail[:tail.index("session.say(spoken_fallback")]
        self.assertIn(
            'if s15_on and live.get("phase") in _closing_s15.QNA_NO_REASK_PREFIX_PHASES:',
            tail)
        self.assertIn("_closing_s15.qna_fallback_without_reask_prefix(", tail)
        self.assertIn('last_fallback_text.get("s15_spoken", prev_fallback)', tail)
        self.assertIn('last_fallback_text["s15_spoken"] = spoken_fallback', tail)

    def test_the_rule_drops_the_reask_prefix_for_a_repeated_invite(self):
        invite = s15.INVITE
        varied = phone.phone_vary_repeated_fallback(invite, invite, 0)
        self.assertNotEqual(varied, invite, "baseline would prefix a repeat")
        for phase in sorted(closing_mod.QNA_NO_REASK_PREFIX_PHASES):
            with self.subTest(phase=phase):
                shaped = closing_mod.qna_fallback_without_reask_prefix(invite, None, phase)
                self.assertEqual(shaped, invite)
                for prefix in phone.PHONE_REASK_VARIATION_PREFIXES:
                    self.assertFalse(shaped.startswith(prefix))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
