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
            self.assertIn('schedule', spoken)
            rig.clock.advance(70)
            self.assertEqual(rig.engine.director.stage_id, 'time')
            await rig.flush()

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

    async def test_staged_success_failure_and_mismatch_never_open_in_dark_slice(self):
        for staged, mode, failure in [(True, 'staged_v1', False), (True, 'staged_v1', True),
                                      (False, 'staged_v1', False), (True, None, False)]:
            interview = self.interview(staged)
            interview.context = {'roleplay_mode': mode} if mode else {}
            if failure:
                interview.writer.admin_log.side_effect = RuntimeError('offline')
            interview.wire_events = mock.Mock()
            interview._schedule_residency_deadline = mock.Mock()
            interview._start_line_warmup = mock.Mock()
            interview._seed_candidate_from_room = mock.Mock()
            interview._wait_for_candidate = mock.AsyncMock(return_value=True)
            interview._activate = mock.AsyncMock(return_value=True)
            interview._finish = mock.AsyncMock(side_effect=lambda outcome, **kwargs: outcome)
            interview._begin_exit = mock.Mock()
            interview._queue_fidelity = mock.Mock()
            interview._drain_background = mock.AsyncMock()
            interview._exit = mock.AsyncMock()
            interview._run_opening = mock.AsyncMock()
            self.assertEqual(await interview.run(), 'configuration_failed')
            interview._run_opening.assert_not_awaited()
            interview._activate.assert_not_awaited()


if __name__ == '__main__':
    unittest.main()
