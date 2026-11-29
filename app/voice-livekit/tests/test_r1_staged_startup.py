"""S02 acknowledged startup marker and dark admission, with no external calls."""
import asyncio
import os
import unittest
from types import SimpleNamespace
from unittest import mock

from r1_context import R1ContextError
from r1_persistence import R1TurnWriter
from r1_replies import choose_persona
from r1_session import R1Interview


class Startup(unittest.IsolatedAsyncioTestCase):
    async def test_staged_session_latches_profile_before_copy_and_freezes_at_pickup(self):
        from tests.test_r1_integration import Rig
        from r1_phases import R1Phase
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
            rig = Rig()
        interview = rig.interview
        self.assertEqual(interview.machine.timing_profile.roleplay_hard_sec, 1500)
        self.assertIn('thirty-five minutes', interview.render_line('L-OPEN'))
        # Creating the engine while answering transition questions is allowed.
        engine = interview.engine
        self.assertTrue(engine._staged_roleplay)
        interview._enter(R1Phase.TRANSITION)
        rig.clock.advance(800)
        interview._enter(R1Phase.ROLEPLAY)
        self.assertEqual(engine.director.pickup_s, 800)
        self.assertEqual(engine.director.budget_sec, 1165)
        interview._enter(R1Phase.ASIDE)
        rig.clock.advance(45)
        interview._enter(R1Phase.ROLEPLAY)
        self.assertEqual(engine.director.pickup_s, 800)
        self.assertEqual(interview.machine.roleplay_elapsed, 0)
        await rig.flush()

    async def test_staged_meet_keeps_disclosure_routing_and_browser_fallback(self):
        from tests.test_r1_integration import Rig
        from r1_meet import MeetChannel, MEET_PROFILES
        for meet in (None, MeetChannel('meet-test', MEET_PROFILES['r1_dex_sales'])):
            with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
                rig = Rig(meet=meet)
            opening = rig.interview.render_line('L-OPEN')
            self.assertIn('thirty-five minutes', opening)
            self.assertIn('twenty-five minutes', opening)
            if meet:
                self.assertIn('recorded', opening)
            await rig.flush()

    async def test_staged_scripted_audio_flows_through_session_and_records_delivery(self):
        from tests.test_r1_integration import Rig
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1', 'R1_PROBE_FIRST': '0'}):
            rig = Rig()
            await rig.start_roleplay()
            spoken = await rig.converse('The fee is $9000. Shall I send the enrolment link?', advance=10)
            self.assertIn('come back to cost', spoken)
            spoken = await rig.converse('How could this fit your needs?', advance=350)
            self.assertTrue(rig.engine.scheduler.is_delivered('F2-PRIMARY'))
            # S12: the session streams the model's reply for the staged turn through the guard
            # and appends the authored surface only because the reply missed its markers.
            surface = rig.engine.staged_facts.facts['time'].surface_text
            self.assertTrue(spoken.endswith(surface), spoken)
            self.assertNotEqual(spoken, surface)
            spoken = await rig.converse('The programme is flexible for everyone.', advance=10)
            # A hint is heard verbatim after the model's short lead-in.
            self.assertTrue(spoken.endswith(rig.engine.staged_facts.facts['time'].hints[0]), spoken)
            self.assertEqual(rig.engine.staged_facts.records['time']['max_hint_strength'], 1)
            rig.clock.advance(70)
            self.assertEqual(rig.engine.director.stage_id, 'time')
            await rig.flush()

    async def test_staged_call_map_references_the_rows_the_session_wrote(self):
        """S06: learner lines and candidate turns are referenced by their own transcript rows."""
        from tests.test_r1_integration import Rig
        from r1_stages import staged_call_map
        from r1_content import content_identity
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1', 'R1_PROBE_FIRST': '0'}):
            rig = Rig()
            await rig.start_roleplay()
            await rig.converse('The fee is $9000. Shall I send the enrolment link?', advance=10)
            await rig.converse('How could this fit your needs?', advance=350)
            await rig.flush()
            saved = {row['index']: row for row in rig.writer.saved}
            learner = rig.engine._staged_learner_rows
            self.assertTrue(learner)
            for index in learner.values():
                self.assertEqual((saved[index]['speaker'], saved[index]['phase']), ('bot', 'roleplay'))
            m = staged_call_map(rig.engine.admin_log(final=True), content_identity(True).version)
            parked = [e for e in m['events'] if e['kind'] == 'price_parked']
            self.assertTrue(parked and parked[0]['parking_spoken'])
            self.assertEqual(saved[parked[0]['turn_index']]['speaker'], 'candidate')
            self.assertEqual(saved[parked[0]['reply_turn_index']]['speaker'], 'bot')
            self.assertIn('come back to cost', saved[parked[0]['reply_turn_index']]['text'])
            surface = next(e for e in m['events'] if e['kind'] == 'objection_surface')
            self.assertIn(rig.engine.staged_facts.facts['time'].surface_text,
                          saved[surface['turn_index']]['text'])

    def interview(self, staged=True):
        interview = R1Interview.__new__(R1Interview)
        interview._staged_roleplay = staged
        interview.context = {'roleplay_mode': 'staged_v1'} if staged else {}
        interview.writer = SimpleNamespace(admin_log=mock.AsyncMock())
        interview._choice = choose_persona({}, seed='s02-golden')
        return interview

    async def test_marker_is_awaited_and_legacy_posts_nothing(self):
        for staged in (False, True):
            interview = self.interview(staged)
            await interview._persist_staged_mode()
            self.assertEqual(interview.writer.admin_log.await_count, int(staged))
            if staged:
                self.assertEqual(interview.writer.admin_log.call_args.kwargs['payload']['roleplay_mode'], 'staged_v1')

    async def test_failed_or_timed_out_marker_is_a_configuration_error(self):
        for error in (RuntimeError('offline'), TimeoutError()):
            interview = self.interview()
            interview.writer.admin_log.side_effect = error
            with self.assertRaises(R1ContextError):
                await interview._persist_staged_mode()

    async def test_harness_opening_cannot_overtake_marker_acknowledgement(self):
        interview = self.interview()
        entered, acknowledged = asyncio.Event(), asyncio.Event()
        opening = mock.AsyncMock()
        async def write(**kwargs):
            entered.set()
            await acknowledged.wait()
        interview.writer.admin_log.side_effect = write
        async def harness():
            await interview._persist_staged_mode()
            await opening()
        task = asyncio.create_task(harness())
        try:
            await asyncio.wait_for(entered.wait(), 1)
            opening.assert_not_awaited()
            # Once latched, changing the environment cannot change the identity.
            with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '0'}):
                acknowledged.set()
                await task
            opening.assert_awaited_once()
        finally:
            task.cancel()

    async def test_startup_marker_has_a_real_deadline_and_cancellation_propagates(self):
        interview = self.interview()
        async def hang(**kwargs):
            await asyncio.Event().wait()
        interview.writer.admin_log.side_effect = hang
        real_wait_for = asyncio.wait_for
        async def short_deadline(awaitable, *, timeout):
            self.assertEqual(timeout, 10.0)
            return await real_wait_for(awaitable, timeout=0.01)
        with mock.patch('r1_session.asyncio.wait_for', side_effect=short_deadline):
            with self.assertRaises(R1ContextError):
                await interview._persist_staged_mode()
        interview.writer.admin_log.side_effect = asyncio.CancelledError()
        with self.assertRaises(asyncio.CancelledError):
            await interview._persist_staged_mode()

    async def test_missing_writer_session_and_unacknowledged_response_fail_closed(self):
        for session_id, reply in [(None, {'ok': True}), ('s02', {}), ('s02', {'ok': False})]:
            writer = R1TurnWriter(session_id, 'screening-s02', requester=mock.Mock(return_value=reply))
            with self.assertRaises(R1ContextError):
                await writer.admin_log('session_facts', payload={}, require_ack=True)

    async def test_acknowledged_writer_posts_existing_route_shape(self):
        requester = mock.Mock(return_value={'ok': True})
        writer = R1TurnWriter('s02', 'screening-s02', requester=requester)
        await writer.admin_log('session_facts', payload={'roleplay_mode': 'staged_v1'}, require_ack=True)
        self.assertEqual(requester.call_args.args[:2], ('/api/internal/r1/admin-log', {
            'room': 'screening-s02', 'event_type': 'session_facts', 'payload': {'roleplay_mode': 'staged_v1'}}))

    def run_ready(self, staged, mode, *, failure=False):
        """An R1Interview whose run() stops at the no-show wait: reaching it means it passed the gate."""
        interview = self.interview(staged)
        interview.context = {'roleplay_mode': mode} if mode else {}
        if failure:
            interview.writer.admin_log.side_effect = RuntimeError('offline')
        interview.wire_events = mock.Mock()
        interview._schedule_residency_deadline = mock.Mock()
        interview._start_line_warmup = mock.Mock()
        interview._seed_candidate_from_room = mock.Mock()
        interview._wait_for_candidate = mock.AsyncMock(return_value=False)
        interview._stop_outcome = mock.Mock(return_value=None)
        interview._activate = mock.AsyncMock(return_value=True)
        interview._finish = mock.AsyncMock(side_effect=lambda outcome, **kwargs: outcome)
        interview._begin_exit = mock.Mock()
        interview._queue_fidelity = mock.Mock()
        interview._drain_background = mock.AsyncMock()
        interview._exit = mock.AsyncMock()
        interview._run_opening = mock.AsyncMock()
        return interview

    async def test_staged_failure_and_mismatch_never_open(self):
        # S09: a failed marker, a staged worker without the API's staged context, a staged context
        # at a legacy worker, and a worker whose residency cannot hold the staged session all stop
        # before anything is spoken, as a retryable configuration error.
        cases = [(True, 'staged_v1', True, None), (False, 'staged_v1', False, None),
                 (True, None, False, None), (True, 'staged_v1', False, '2160')]
        for staged, mode, failure, residency in cases:
            env = {} if residency is None else {'R1_SESSION_MAX_RESIDENCY_SEC': residency}
            with self.subTest(staged=staged, mode=mode, failure=failure, residency=residency), \
                    mock.patch.dict(os.environ, env):
                if residency is None:
                    os.environ.pop('R1_SESSION_MAX_RESIDENCY_SEC', None)
                interview = self.run_ready(staged, mode, failure=failure)
                self.assertEqual(await interview.run(), 'configuration_failed')
                interview._wait_for_candidate.assert_not_awaited()
                interview._run_opening.assert_not_awaited()
                interview._activate.assert_not_awaited()
                if residency is not None:
                    interview.writer.admin_log.assert_not_awaited()

    async def test_staged_ready_writes_the_marker_then_waits_for_the_candidate(self):
        # S09: with the API's staged context and a residency of 2460 s (or the staged default when
        # unset) the acknowledged marker is written first, then the session waits for the candidate.
        for residency in (None, '2460', '9999'):
            env = {} if residency is None else {'R1_SESSION_MAX_RESIDENCY_SEC': residency}
            with self.subTest(residency=residency), mock.patch.dict(os.environ, env):
                if residency is None:
                    os.environ.pop('R1_SESSION_MAX_RESIDENCY_SEC', None)
                interview = self.run_ready(True, 'staged_v1')
                order = []
                interview.writer.admin_log.side_effect = lambda **kwargs: order.append('marker')
                interview._wait_for_candidate.side_effect = lambda *args: order.append('wait') or False
                self.assertEqual(await interview.run(), 'no_show')
                self.assertEqual(order, ['marker', 'wait'])
                payload = interview.writer.admin_log.call_args.kwargs['payload']
                self.assertEqual(payload['roleplay_mode'], 'staged_v1')
                self.assertTrue(interview.writer.admin_log.call_args.kwargs['require_ack'])

    async def test_legacy_run_posts_no_marker_and_ignores_the_staged_residency(self):
        # Flag off: no marker, no residency check, the same path to the no-show wait as before S09.
        for residency in (None, '2160', '2460'):
            env = {} if residency is None else {'R1_SESSION_MAX_RESIDENCY_SEC': residency}
            with self.subTest(residency=residency), mock.patch.dict(os.environ, env):
                if residency is None:
                    os.environ.pop('R1_SESSION_MAX_RESIDENCY_SEC', None)
                interview = self.run_ready(False, None)
                self.assertEqual(await interview.run(), 'no_show')
                interview.writer.admin_log.assert_not_awaited()
                interview._wait_for_candidate.assert_awaited_once()


class StagedResidency(unittest.TestCase):
    """S09: the staged residency has its own default and clamp; the legacy reading is unchanged."""

    def read(self, raw, *, staged):
        import r1_session
        env = {} if raw is None else {'R1_SESSION_MAX_RESIDENCY_SEC': raw}
        with mock.patch.dict(os.environ, env):
            if raw is None:
                os.environ.pop('R1_SESSION_MAX_RESIDENCY_SEC', None)
            return r1_session.residency_seconds(staged=True) if staged else r1_session.residency_seconds()

    def test_legacy_reading_is_exactly_the_old_one(self):
        for raw, expected in [(None, 2160.0), ('2160', 2160.0), ('2460', 2160.0), ('2000', 2000.0),
                              ('30', 60.0), ('nan', 2160.0), ('junk', 2160.0)]:
            with self.subTest(raw=raw):
                self.assertEqual(self.read(raw, staged=False), expected)

    def test_staged_default_and_clamp_are_2460(self):
        from r1_stages import STAGED_TIMING
        self.assertEqual(STAGED_TIMING.residency_sec, 2460)
        for raw, expected in [(None, 2460.0), ('2460', 2460.0), ('9999', 2460.0), ('2160', 2160.0),
                              ('nan', 2460.0), ('junk', 2460.0)]:
            with self.subTest(raw=raw):
                self.assertEqual(self.read(raw, staged=True), expected)

    def test_start_check_refuses_a_residency_that_cannot_hold_the_staged_session(self):
        import r1_session
        for raw, ok in [(None, True), ('2460', True), ('2459', False), ('2160', False)]:
            env = {} if raw is None else {'R1_SESSION_MAX_RESIDENCY_SEC': raw}
            with self.subTest(raw=raw), mock.patch.dict(os.environ, env):
                if raw is None:
                    os.environ.pop('R1_SESSION_MAX_RESIDENCY_SEC', None)
                if ok:
                    r1_session.staged_start_check()
                else:
                    with self.assertRaises(R1ContextError) as raised:
                        r1_session.staged_start_check()
                    self.assertEqual(str(raised.exception), 'r1_staged_residency_short')

    def test_staged_arithmetic_fits_usage_bound_and_meet_recording_timeout(self):
        from r1_stages import STAGED_TIMING
        # 120 s no-show + 2220 s forced close + 15 s close + 90 s rejoin = 2445 <= 2460 residency.
        self.assertLessEqual(120 + STAGED_TIMING.forced_close_sec + 15 + 90, STAGED_TIMING.residency_sec)
        # The API ledger bound (0147) is residency + 30, the hold covers two participants.
        self.assertEqual(STAGED_TIMING.usage_bound_sec, STAGED_TIMING.residency_sec + 30)
        self.assertGreaterEqual(STAGED_TIMING.reservation_minutes * 60, 2 * STAGED_TIMING.usage_bound_sec)
        # The API orphan bound for a staged in_progress session (orphan-lapse.ts, 55 min).
        self.assertEqual(STAGED_TIMING.orphan_idle_sec, 55 * 60)
        self.assertGreater(STAGED_TIMING.orphan_idle_sec, STAGED_TIMING.residency_sec + 90 + 600)
        # The Meet bot joins 120 s early and leaves a recording call at 2700 s (M034 profile).
        self.assertLess(STAGED_TIMING.residency_sec + 120, 2700)


class StagedResidencyDeadline(unittest.IsolatedAsyncioTestCase):
    async def test_deadline_uses_the_staged_reading_and_legacy_is_unchanged(self):
        loop = asyncio.get_running_loop()
        for staged, raw, expected in [(False, None, 2160), (False, '2460', 2160), (True, None, 2460),
                                      (True, '2160', 2160)]:
            env = {} if raw is None else {'R1_SESSION_MAX_RESIDENCY_SEC': raw}
            with self.subTest(staged=staged, raw=raw), mock.patch.dict(os.environ, env):
                if raw is None:
                    os.environ.pop('R1_SESSION_MAX_RESIDENCY_SEC', None)
                interview = R1Interview.__new__(R1Interview)
                interview._staged_roleplay = staged
                interview._residency_handle = None
                interview._on_residency_deadline = mock.Mock()
                interview.machine = SimpleNamespace(session_elapsed=0.0)
                before = loop.time()
                interview._schedule_residency_deadline()
                try:
                    self.assertAlmostEqual(interview._residency_handle.when() - before, expected, delta=1.0)
                finally:
                    interview._residency_handle.cancel()


class SessionJudge(unittest.IsolatedAsyncioTestCase):
    async def test_timeout_uses_existing_deadline_and_changes_no_behavior(self):
        from tests.test_r1_integration import Rig
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
            rig = Rig()
        p = rig.engine.plan_turn('When can you study?', 10)
        before = rig.engine.staged_facts.snapshot()['facts']
        async def runner(messages):
            await asyncio.Event().wait()
        envelope = rig.engine.staged_facts.contexts[p.turn]
        with mock.patch('r1_session.JUDGE_DEADLINE_SECONDS', 0.01):
            await rig.interview._run_judge(runner, rig.engine.judge_messages('', '', turn=p.turn), p.turn, envelope=envelope)
        self.assertEqual(rig.engine.staged_facts.snapshot()['facts'], before)
        self.assertEqual(rig.engine.staged_facts.judge_observations[-1]['status'], 'unavailable')
        await rig.flush()

    async def test_one_inflight_request_and_terminal_cleanup(self):
        from tests.test_r1_integration import Rig
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
            rig = Rig()
        event = asyncio.Event()
        calls = []
        async def runner(messages):
            calls.append(messages)
            await event.wait()
            return None
        rig.interview._judge_runner = runner
        p = rig.engine.plan_turn('Please explain the programme.', 10)
        rig.interview._spawn_judge('Please explain the programme.', p)
        await asyncio.sleep(0)
        q = rig.engine.plan_turn('What time could you study?', 20)
        rig.interview._spawn_judge('What time could you study?', q)
        await asyncio.sleep(0)
        self.assertEqual(len(calls), 1)
        # The occupied slot skips the second turn as unknown, never a queued backlog.
        skipped = rig.engine.staged_facts.judge_observations[-1]
        self.assertEqual((skipped['turn'], skipped['status'], skipped['behavior_applied']),
                         (q.turn, 'not_requested', False))
        task = rig.interview._staged_judge_task
        self.assertIn(task, rig.interview._background)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        self.assertTrue(task.cancelled())
        await rig.flush()


if __name__ == '__main__':
    unittest.main()
