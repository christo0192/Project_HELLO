"""M036 turn-taking integration matrix: S01 + S02 + S04 + S14 together.

S04 (pre-output stale-reply cancellation) and S14 (streamed-tail recovery)
were built side by side on S02's single recovery owner. Each slice's own
suite pins its own flags; this module runs their failure-matrix scenarios
with every combination of the two on top of S01 + S02 and checks the
shared contract:

* one recovery owner per exchange, at most one fallback per episode, and
  nothing left owned after teardown;
* a reply S04 cancelled before any output stays with S02 even when a tail
  record arrives for the same generation (S14 yields: no first audio);
* S14's tail episode owns the exchange: S04 cancels nothing while it runs;
* with no truncation record S14 is inert, so S04's outcomes are unchanged,
  and with S04 installed S14's outcomes are unchanged.

Every profile sets all five flags explicitly, so the ambient environment
cannot change which slices are active. Synthetic schedules only: no
provider call, no candidate data.
"""

from __future__ import annotations

import asyncio
import types
import unittest
from unittest.mock import patch

from tests.test_m036_preoutput_cancel import (
    _CONT, _CoordinatorCase, _Rig, _Schedule,
)
from tests.test_m036_recovery import _InferencePump, _Recorder
from tests.test_m036_streamed_tail_recovery import _Prefix, _TailCase

import agent as agent_mod
import phone_recovery
import phone_stale_cancel as sc


_NAMES = (
    "PHONE_M036_BUNDLE", "PHONE_INTERRUPTED_CREDIT_GUARD", "PHONE_WATCHDOG_SPEECH_PAUSE",
    "PHONE_STALE_REPLY_CANCEL", "PHONE_STREAMED_TAIL_RECOVERY",
)


def _profile(*, master=True, s01=True, s02=True, s04=False, s14=False):
    return dict(zip(_NAMES, ("on" if v else "off" for v in (master, s01, s02, s04, s14))))


OWNER = _profile()                                   # S01 + S02 only
S04_ON = _profile(s04=True)
S14_ON = _profile(s14=True)
ALL_ON = _profile(s04=True, s14=True)
MASTER_OFF = _profile(master=False, s04=True, s14=True)
OFF = _profile(master=False, s01=False, s02=False)


def _record(agent, generation, action="ask_owed"):
    return {"reason": "premature_closing", "action": action, "generation": generation,
            "leg": id(agent), "prefix_chars": 16}


# -- S04's coordinator schedules with S14 on ---------------------------------

class _MatrixCoordinator(_CoordinatorCase):
    """S04's schedule harness, optionally reporting a truncated tail for the
    generation in flight ``tail_at`` seconds into the first round, and
    recording S02's controller and S14's tail state."""

    tail_at: float | None = None

    def setUp(self):
        _Recorder.instances = []
        self.agents = []

    async def _round(self, clock, sch, agent, hooks, speaking, ended):
        self.agents.append(agent)
        if self.tail_at is not None and len(self.agents) == 1:
            def report():
                agent._on_streamed_tail_truncated(
                    _record(agent, agent._expected_reply_generation_snapshot()))
            asyncio.get_running_loop().call_later(self.tail_at, report)
        return await super()._round(clock, sch, agent, hooks, speaking, ended)

    def go(self, profile, schedule, **kwargs):
        self.agents = []
        with patch.object(phone_recovery, "RecoveryController", _Recorder):
            out = self.run_virtual(
                lambda clock: self._scenario(clock, schedule, **kwargs), profile)
        controller = _Recorder.instances[-1] if _Recorder.instances else None
        agent = self.agents[0] if self.agents else None
        tail = getattr(agent, "_m036_tail_state", None) if agent is not None else None
        out["owner"] = {
            "exits": list(controller.exits) if controller else None,
            "active_after_teardown": controller.active is not None if controller else None,
            "fallback_claims": list(agent._m036_tail_state["fallback_generation"])
            if tail else None,
        }
        out["tail_exits"] = [r["exit"] for r in tail["records"]] if tail else None
        out["tail_counters"] = dict(tail["counters"]) if tail else None
        return out


def _without_tail(outcome):
    """The fields S14 may not change when no truncation record arrives."""
    return {k: v for k, v in outcome.items() if k not in {"tail_exits", "tail_counters"}}


class TestS04ScenariosWithS14On(_MatrixCoordinator):
    """No truncation record: S14 is inert and S04's outcomes are unchanged."""

    SCHEDULES = {
        "cancel_then_one_s02_fallback": dict(
            schedule=_Schedule(resume=0.3, frame=None, eou_lag=9.0)),
        "cancel_with_frame_vetoed": dict(
            schedule=_Schedule(resume=0.3, frame=2.6, handle_drain=1.0)),
        "reserve_kept_over_three_rounds": dict(
            schedule=_Schedule(resume=0.3, frame=2.6, handle_drain=1.0), rounds=3),
        "cancels_then_stalled_reply": dict(
            schedule=_Schedule(resume=0.3, frame=2.6, handle_drain=1.0),
            rounds=2, tail="stall", settle=15.0),
        "cancels_then_empty_reply": dict(
            schedule=_Schedule(resume=0.3, frame=2.6, handle_drain=1.0),
            rounds=2, tail="empty", settle=15.0),
        "late_eou_never_doubles": dict(
            schedule=_Schedule(resume=0.8, frame=None, eou_lag=2.0)),
    }

    def test_every_s04_failure_case_is_identical_with_s14_on(self):
        for name, case in self.SCHEDULES.items():
            case = dict(case)
            schedule = case.pop("schedule")
            with self.subTest(case=name):
                s04 = self.go(S04_ON, schedule, **case)
                both = self.go(ALL_ON, schedule, **case)
                self.assertEqual(_without_tail(both), _without_tail(s04))
                self.assertEqual(both["tail_exits"], [])
                self.assertEqual(both["tail_counters"], {})
                self.assertLessEqual(len(both["says"]), 1, both["says"])
                self.assertFalse(both["owner"]["active_after_teardown"])
                # S04 really acted in these cases (the comparison is not vacuous).
                self.assertGreaterEqual(both["counters"].get("cancelled", 0), 1)

    def test_master_off_with_every_child_on_equals_off(self):
        schedule = _Schedule(resume=0.3, frame=None, eou_lag=9.0)
        self.tail_at = 2.5
        self.assertEqual(self.go(MASTER_OFF, schedule), self.go(OFF, schedule))


class TestCancelledReplyThenTailRecord(_MatrixCoordinator):
    """S04 cancels the reply before any frame (2.17 s); 0.33 s later the
    streamed reply's tail veto reports a truncation for that same generation.
    S14 must yield (no first audio): S02 stays the one owner and speaks the
    one fallback, exactly as without S14."""

    tail_at = 2.5

    def test_s02_keeps_the_one_fallback_and_s14_yields(self):
        schedule = _Schedule(resume=0.3, frame=None, eou_lag=9.0)
        both = self.go(ALL_ON, schedule)
        s04 = self.go(S04_ON, schedule)
        self.assertEqual(both["counters"]["cancelled"], 1)
        self.assertEqual(both["counters"]["ownership_transferred"], 1)
        self.assertEqual(both["tail_exits"], ["watchdog_owned"])
        self.assertEqual(both["tail_counters"],
                         {"truncated_ask_owed": 1, "watchdog_owned": 1})
        self.assertEqual(len(both["says"]), 1, both["says"])
        self.assertEqual(both["says"], s04["says"])
        # Due 4.0 s after the resumption's own speech end (1.3 s).
        self.assertLessEqual(both["says"][0], 1.3 + 4.0 + 0.05)
        self.assertEqual(both["owner"]["exits"], s04["owner"]["exits"])
        self.assertFalse(both["owner"]["active_after_teardown"])

    def test_without_s04_the_watchdog_still_owns_the_one_fallback(self):
        schedule = _Schedule(resume=0.3, frame=None, eou_lag=9.0)
        s14 = self.go(S14_ON, schedule)
        owner = self.go(OWNER, schedule)
        self.assertEqual(s14["tail_exits"], ["watchdog_owned"])
        self.assertEqual(s14["says"], owner["says"])
        self.assertEqual(len(s14["says"]), 1, s14["says"])
        self.assertIsNone(s14["counters"])        # S04 not installed
        self.assertFalse(s14["owner"]["active_after_teardown"])


# -- S14's tail scenarios with S04 installed ---------------------------------

class TestS14ScenariosWithS04Installed(_TailCase):
    """S14's coordinator scenarios with S04 installed beside it must equal the
    same profile without S04, and S04 must cancel nothing."""

    def _pair(self, steps, **kwargs):
        seen = {}

        def probe(fn):
            async def wrapped(ctx):
                result = await fn(ctx)
                canceller = getattr(ctx.agent, "_m036_stale_cancel", None)
                seen["installed"] = canceller is not None
                seen["counters"] = dict(canceller.counters) if canceller is not None else {}
                return result
            return wrapped

        without = self.tail(S14_ON, steps, **kwargs)
        with_s04 = self.tail(ALL_ON, probe(steps), **kwargs)
        return without, with_s04, seen

    @staticmethod
    def _normal(outcome):
        """The outcome without per-run object ids (leg and handle ids)."""
        out = dict(outcome)
        result = dict(out.get("result") or {})
        tail = result.get("tail")
        if isinstance(tail, dict):
            tail = dict(tail)
            tail["records"] = [
                {k: v for k, v in record.items() if k not in {"leg", "handle_id"}}
                for record in tail["records"]
            ]
            tail["seen"] = sorted(tail["seen"])
            result["tail"] = tail
        out["result"] = result
        return out

    def _check(self, without, with_s04, seen):
        self.assertTrue(seen["installed"], "S04 was not active in this harness")
        self.assertNotIn("cancelled", seen["counters"])
        self.assertEqual(self._normal(with_s04), self._normal(without))
        self.assertLessEqual(len(with_s04["says"]), 1, with_s04["says"])
        self.assertFalse(with_s04["active"])

    def test_owed_ask_once_after_prefix_drain(self):
        async def steps(ctx):
            await self.drain_at(ctx, 3.5)
        without, with_s04, seen = self._pair(steps)
        self._check(without, with_s04, seen)
        self.assertEqual(len(with_s04["says"]), 1)
        self.assertEqual(with_s04["exits"], ["fallback_spoken"])

    def test_candidate_speaking_after_the_prefix_then_one_ask(self):
        async def steps(ctx):
            await asyncio.sleep(2.0)
            ctx.prefix.finish()
            ctx.speaking["value"] = True
            pump = _InferencePump(ctx.speaking, speaking=True)
            await asyncio.sleep(8.0)
            await pump.stop()
            ctx.speaking["value"] = False
            ctx.speaking["ended_mono"] = agent_mod._monotonic()
            ctx.ended.set()
            await asyncio.sleep(8)
        without, with_s04, seen = self._pair(steps)
        self._check(without, with_s04, seen)
        self.assertEqual(len(with_s04["says"]), 1)

    def test_prefix_drain_stall_stops_the_exact_handle_then_asks(self):
        async def steps(ctx):
            await asyncio.sleep(20)
        without, with_s04, seen = self._pair(steps)
        self._check(without, with_s04, seen)
        self.assertEqual(with_s04["result"]["interrupts"], [True])
        self.assertEqual(len(with_s04["says"]), 1)

    def test_candidate_answer_before_recovery_supersedes(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)
            await self.turn(ctx.hooks, "Two months, and I can negotiate it.")
            await ctx.agent._on_reply_expected()
            ctx.agent._on_tts_first_frame(
                ctx.agent._expected_reply_generation_snapshot(),
                ctx.clock.monotonic(), ctx.clock.wall(),
            )
            ctx.prefix.finish()
            await asyncio.sleep(10)
        without, with_s04, seen = self._pair(steps)
        self._check(without, with_s04, seen)
        self.assertEqual(with_s04["says"], [])
        self.assertEqual(with_s04["exits"], ["superseded"])

    def test_barge_into_the_prefix_hands_the_floor_to_the_candidate(self):
        async def steps(ctx):
            await asyncio.sleep(1.0)
            ctx.prefix.interrupted = True
            ctx.prefix.finish()
            await asyncio.sleep(10)
        without, with_s04, seen = self._pair(steps)
        self._check(without, with_s04, seen)
        self.assertEqual(with_s04["says"], [])
        self.assertEqual(with_s04["exits"], ["tail_prefix_interrupted"])

    def test_output_stall_is_owned_by_the_watchdog_once(self):
        # Built like S14's own case: the prefix never reaches first audio.
        def body_for(profile):
            seen = {}

            async def body(ctx):
                ctx.hooks["reply_handle"][0] = _Prefix(stops_on_interrupt=True)
                await asyncio.sleep(1.0)
                ctx.agent._on_streamed_tail_truncated(self.record(ctx))
                await asyncio.sleep(12)
                canceller = getattr(ctx.agent, "_m036_stale_cancel", None)
                seen["installed"] = canceller is not None
                seen["counters"] = dict(canceller.counters) if canceller is not None else {}
                return {"tail": ctx.agent._m036_tail_state}
            return self.run_profile(profile, body), seen

        without, _ = body_for(S14_ON)
        with_s04, seen = body_for(ALL_ON)
        self._check(without, with_s04, seen)
        self.assertEqual(len(with_s04["says"]), 1)
        self.assertEqual(with_s04["fallbacks"], 1)


# -- the ownership rules at unit level ---------------------------------------

class TestTailEpisodeOwnership(unittest.TestCase):
    def test_s04_cancels_nothing_while_a_tail_episode_owns_the_exchange(self):
        rig = _Rig()
        handle = rig.arm()
        episode, token = phone_recovery.open_tail(
            rig.recovery, generation=1, exchange=1, revision=1,
            snapshot={"phase": "screening", "fallback": "Q?", "objective": "Q?"},
            reason="premature_closing", action="ask_owed",
        )
        self.assertIsNotNone(episode)
        self.assertIs(rig.recovery.active, episode)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(handle.calls, [])
        self.assertEqual(rig.c.counters["abandoned_recovery_owns"], 1)
        self.assertEqual(rig.recovery.cancels, {})
        rig.recovery.release(token)
        self.assertIsNone(rig.recovery.active)

    def test_a_tail_episode_is_never_opened_beside_an_adopted_s04_handoff(self):
        rig = _Rig()
        rig.arm()
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(rig.c.counters["cancelled"], 1)
        token = rig.recovery.arm(1, rearm=True)
        owner = rig.recovery.fire(token, generation=1, exchange=1, revision=1,
                                  snapshot={"fallback": "Q?"}, cause="no_first_audio")
        self.assertIsNotNone(owner)
        episode, tail_token = phone_recovery.open_tail(
            rig.recovery, generation=1, exchange=1, revision=1,
            snapshot={"phase": "screening", "fallback": "Q?", "objective": "Q?"},
            reason="premature_closing", action="ask_owed",
        )
        self.assertIsNone(episode)
        self.assertIsNone(tail_token)
        self.assertIs(rig.recovery.active, owner)
        self.assertEqual(rig.recovery.counters.get("tail_owned_by_active"), 1)

    def test_a_tail_say_line_is_never_tracked_as_a_cancellable_reply(self):
        rig = _Rig()
        rig.c.on_armed(rig.generation, rearm=False, exchange=1, revision=1)
        interrupts = []
        say_line = types.SimpleNamespace(
            allow_interruptions=True, interrupted=False,
            interrupt=lambda **kwargs: interrupts.append(kwargs), done=lambda: False)
        rig.handle = say_line
        rig.c.on_speech_created(types.SimpleNamespace(speech_handle=say_line, source="say"))
        self.assertEqual(rig.c.reply.untracked, "untracked_speech")
        self.assertIsNone(rig.c.reply.handle)
        rig.resume()
        rig.final(_CONT)
        self.assertEqual(interrupts, [])
        self.assertNotIn("cancelled", rig.c.counters)
        self.assertEqual(rig.recovery.cancels, {})
        self.assertFalse(rig.c.frame_vetoed(rig.generation))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
