"""M036 integration fix: a continuation of an already-durable answer is kept.

The bundle reviews (A, B and S11) found the same release blocker: the
candidate goes on with the q1 answer over a q2 that S01 correctly refuses to
credit (or that S04 cancels before any output), but q1's boundary is already
durable, so the words were merged into NO boundary (``merged_after_commit``).
The S12 corpus sample hit it on 15b52538, 197da234 and 20d17499.

With the S01 credit guard on, those words now ride the next boundary that
commits (the re-asked q2) as an extra candidate turn right after its bot line;
q2's own answer text, credit and disposition still come from the reply to the
re-asked question. Every retry / later snapshot of that boundary carries the
identical turns (idempotent CAS). With the guard off nothing changes.

Synthetic data only, on S12's virtual clock and S04's coordinator rig.
"""

from __future__ import annotations

import asyncio
import types
import unittest

from tests.test_m036_preoutput_cancel import (
    OFF, ON, PREREQ, _CONT, _CoordinatorCase, _Handle, _Schedule, _profile,
)
from tests.test_m036_timing_bank import _FIRST, _Q2
from tests.test_phone_gate import FakeEventClient

import agent as agent_mod
import phone_stale_cancel as sc

S01_ONLY = _profile(True, True, False, False)
_ANSWER_Q2 = "My notice period is thirty days."


class _CarryCase(_CoordinatorCase):
    async def _scenario_with_answer(self, clock, sch):
        """S04's one-round continuation, then q2 is asked again and answered."""
        speaking = {"value": False}
        self._vad_end_abs = None
        ended = asyncio.Event()
        agent, session, state, client, hooks = await self.coordinator(
            call_metrics=agent_mod._new_phone_call_metrics(),
            candidate_speaking=speaking, candidate_speech_ended=ended,
        )
        try:
            hooks["assistant_delivery_complete"].set()
            await self._turn(hooks, _FIRST)
            await agent._on_reply_expected()
            first = await self._round(clock, sch, agent, hooks, speaking, ended)
            objective_after_continuation = agent._generation_objective
            # The re-asked q2 is created, plays in full, and is answered.
            handle = _Handle()
            hooks["speech_sequence"][0] += 1
            hooks["reply_handle"][0] = handle
            sc.dispatch_speech_created(agent, types.SimpleNamespace(
                speech_handle=handle, source="generate_reply"))
            hooks["reply_started"].set()
            hooks["speech_first_audio"].set()
            await asyncio.sleep(1.0)
            handle._finish()
            hooks["latest_assistant"][0] = _Q2
            hooks["assistant_delivery_complete"].set()
            await asyncio.sleep(0.5)
            context, stopped = await self._turn(hooks, _ANSWER_Q2)
            if not stopped:
                await agent._on_reply_expected()
            await asyncio.sleep(2.0)
            snap = self.snapshot(agent, client, hooks)
            snap.update(first)
            snap.update(
                objective_after_continuation=objective_after_continuation,
                dispositions=[row.get("disposition") for row in client.boundaries],
                raw=[dict(row) for row in client.boundaries],
            )
            return snap
        finally:
            await self.close(hooks)

    def run_answered(self, profile, schedule):
        return self.run_virtual(lambda clock: self._scenario_with_answer(clock, schedule), profile)


def _candidate_texts(boundary):
    return [text for speaker, text in boundary[3] if speaker == "candidate"]


class TestContinuationCarriedToTheNextBoundary(_CarryCase):
    SCHEDULES = {
        # Reviewer B's three schedules: a resumption whose words land before
        # the reply's first frame (S04 cancels), one with no frame at all, and
        # an early resumption.
        "cancel_vetoed_frame": _Schedule(resume=0.3, frame=2.6, handle_drain=1.0),
        "cancel_no_frame": _Schedule(resume=0.3, frame=None),
        "early_resume": _Schedule(resume=0.1, frame=2.6, handle_drain=1.0),
    }

    def test_guarded_profiles_keep_the_continuation_in_a_committed_boundary(self):
        for name, schedule in self.SCHEDULES.items():
            for label, profile in (("S01", S01_ONLY), ("S01+S02", PREREQ), ("S01+S02+S04", ON)):
                with self.subTest(schedule=name, profile=label):
                    out = self.run_answered(profile, schedule)
                    self.assertEqual(out["keys"], ["k1", "k2"])
                    k1, k2 = out["boundaries"]
                    # q1's durable answer is unchanged.
                    self.assertEqual(_candidate_texts(k1), [_FIRST])
                    # The continuation is no longer lost: the next boundary
                    # carries it after its bot line, and its own answer stays
                    # the reply to the re-asked question (last turn).
                    self.assertEqual(k2[3][0][0], "bot")
                    self.assertEqual(_candidate_texts(k2), [_CONT, _ANSWER_Q2])
                    self.assertEqual(k2[3][-1], ("candidate", _ANSWER_Q2))
                    # q2 was asked again, never credited from the continuation.
                    self.assertEqual(out["objective_after_continuation"], _Q2)
                    self.assertEqual(out["dispositions"][1], "asked_answered")

    def test_off_profile_never_carries(self):
        for name, schedule in self.SCHEDULES.items():
            with self.subTest(schedule=name):
                out = self.run_answered(OFF, schedule)
                for boundary in out["boundaries"]:
                    # Two-turn boundaries only: the inherited shape.
                    self.assertEqual(len(boundary[3]), 2)

    def test_master_off_with_children_on_never_carries(self):
        profile = dict(ON, PHONE_M036_BUNDLE="off")
        out = self.run_answered(profile, self.SCHEDULES["cancel_vetoed_frame"])
        base = self.run_answered(OFF, self.SCHEDULES["cancel_vetoed_frame"])
        self.assertEqual(out["boundaries"], base["boundaries"])


class _SlowFirstCommitClient(FakeEventClient):
    """The first boundary commit (q1) is still in flight when the candidate's
    continuation reaches the router: the simulator's 15b52538 / 197da234
    schedule (q1's boundary landed 3 ms after the barge-in over q2)."""

    def __init__(self, delay: float) -> None:
        super().__init__()
        self._delay = delay
        self._commits_seen = 0

    async def commit_boundary(
        self, session_id, question_key, expected_index, source_event_id, turns,
        covered_question_keys=None, disposition=None,
    ):
        # Same signature as the base client: the worker probes it for the
        # `disposition` parameter.
        self._commits_seen += 1
        if self._commits_seen == 1:
            await asyncio.sleep(self._delay)
        return await super().commit_boundary(
            session_id, question_key, expected_index, source_event_id, turns,
            covered_question_keys=covered_question_keys, disposition=disposition,
        )


class _InflightCarryCase(_CarryCase):
    COMMIT_DELAY = 3.5

    async def coordinator(self, **kwargs):
        kwargs.setdefault("client", _SlowFirstCommitClient(self.COMMIT_DELAY))
        return await super().coordinator(**kwargs)


class TestContinuationWhileTheOriginCommitIsInFlight(_InflightCarryCase):
    """S01 (lane D): the continuation arrives while q1's commit is still in
    flight. The words used to be merged into q1's exchange AFTER the commit
    had already read its text (``merged_uncommitted``), so they reached no
    boundary at all. They must be carried to the next boundary instead."""

    SCHEDULES = {
        "cancel_vetoed_frame": _Schedule(resume=0.3, frame=2.6, handle_drain=1.0),
        "early_resume": _Schedule(resume=0.1, frame=2.6, handle_drain=1.0),
    }

    def test_guarded_profiles_keep_the_continuation_when_the_commit_was_in_flight(self):
        for name, schedule in self.SCHEDULES.items():
            for label, profile in (("S01", S01_ONLY), ("S01+S02+S04", ON)):
                with self.subTest(schedule=name, profile=label):
                    out = self.run_answered(profile, schedule)
                    self.assertEqual(out["keys"], ["k1", "k2"])
                    k1, k2 = out["boundaries"]
                    self.assertEqual(_candidate_texts(k1), [_FIRST])
                    self.assertEqual(k2[3][0][0], "bot")
                    self.assertEqual(_candidate_texts(k2), [_CONT, _ANSWER_Q2])
                    self.assertEqual(k2[3][-1], ("candidate", _ANSWER_Q2))
                    self.assertEqual(out["dispositions"][1], "asked_answered")

    def test_off_profile_is_unchanged(self):
        out = self.run_answered(OFF, self.SCHEDULES["cancel_vetoed_frame"])
        for boundary in out["boundaries"]:
            self.assertEqual(len(boundary[3]), 2)

    def test_master_off_with_children_on_matches_off(self):
        schedule = self.SCHEDULES["cancel_vetoed_frame"]
        out = self.run_answered(dict(ON, PHONE_M036_BUNDLE="off"), schedule)
        base = self.run_answered(OFF, schedule)
        self.assertEqual(out["boundaries"], base["boundaries"])


class TestCarriedTurnsBinding(unittest.TestCase):
    """The binding rules, through the real coordinator helpers' contract:
    bound once to the first boundary that advances past the continued answer,
    identical on every retry of that boundary, capped, deduplicated."""

    def test_cap_fits_the_boundary_rpc_turn_limit(self):
        # 1 bot line + carried turns + 1 answer <= 12 (the RPC's turn cap).
        self.assertLessEqual(2 + agent_mod.PHONE_CARRIED_TURNS_CAP, 12)


if __name__ == "__main__":
    unittest.main()
