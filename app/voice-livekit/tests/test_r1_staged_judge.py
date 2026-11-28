"""S04 fenced, one-turn-late, bounded advisory evidence; no remote calls."""
import asyncio
import copy
import json
import os
import unittest
from unittest.mock import patch

from r1_personas import resolve_persona
from r1_roleplay import RolePlayEngine
from r1_tracker import parse_staged_judge_output


def verdict(text, *, fact='time', fit='tailored', probes=None):
    return {'schema': 1, 'asked_fact': probes or {},
            'answer': {'fit': fit, 'fact_id': fact, 'span': [0, len(text)]}}


class Judge(unittest.TestCase):
    def engine(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            return RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)

    def test_raw_unicode_spans_schema_and_clipped_or_oversize_fail_closed(self):
        text = '🙂 When could you study?'
        valid = {'schema': 1, 'asked_fact': {'time': {'value': 'yes', 'span': [2, len(text)]}}}
        result = parse_staged_judge_output(valid, text, ('time',), None)
        self.assertEqual(result.asked_fact['time'], (2, len(text)))
        for raw in ('{"schema":1', 'x' * 4097, {**valid, 'phase': 'finish'},
                    {**valid, 'schema': True}, {**valid, 'schema': 2},
                    {**valid, 'asked_fact': {'time': {'value': 'yes', 'span': [0, 999]}}},
                    {**valid, 'asked_fact': {'funding': {'value': 'yes', 'span': [2, len(text)]}}},
                    {**valid, 'asked_fact': {'time': {'value': 'yes', 'span': [True, 3]}}}):
            self.assertIsNone(parse_staged_judge_output(raw, text, ('time',), None), raw)
        self.assertIsNone(parse_staged_judge_output(verdict(text), text, ('time',), None))

    def test_no_hidden_fact_in_fit_rubric_and_no_bot_text_as_evidence(self):
        e = self.engine()
        plan = e.plan_turn('Please explain the programme.', 360)
        messages = e.judge_messages('Please explain the programme.', 'ignored future line', turn=plan.turn)
        payload = json.loads(messages[-1]['content'])
        self.assertEqual(payload['audible_facts'], {})
        self.assertEqual(payload['candidate_text'], 'Please explain the programme.')
        self.assertNotIn('two kids', json.dumps(payload))
        self.assertFalse(e.apply_judge(verdict('two kids plus weekend catch-up'), plan.turn))

    def test_fast_positive_waits_for_next_plan_and_duplicates_are_idempotent(self):
        e = self.engine()
        p = e.plan_turn('What time could you study?', 10)
        e.record_spoken(p, p.scripted_text)
        text = 'The timetable can accommodate your home responsibilities through a recovery slot.'
        p = e.plan_turn(text, 360)
        before = p.scripted_text
        self.assertTrue(e.apply_judge(verdict(text), p.turn))
        self.assertEqual(p.scripted_text, before)
        self.assertFalse(any(a['source'] == 'judge' for a in e.staged_facts.answers))
        self.assertFalse(e.apply_judge(verdict(text), p.turn))
        e.plan_turn('Please continue with your concern.', 370)
        self.assertTrue(any(a['source'] == 'judge' and a['behavior_applied'] for a in e.staged_facts.answers))

    def test_unknown_timeout_malformed_and_generic_leave_behavior_equal_to_no_judge(self):
        for raw in (None, '{', {'schema': 1}, {'schema': 1, 'asked_fact': {}, 'answer': {'fit': 'unsure'}}):
            a, b = self.engine(), self.engine()
            p = a.plan_turn('Please describe your concern.', 360)
            q = b.plan_turn('Please describe your concern.', 360)
            a.record_spoken(p, p.scripted_text)
            b.record_spoken(q, q.scripted_text)
            a.apply_judge(raw, p.turn)
            p = a.plan_turn('The programme has excellent content.', 380)
            q = b.plan_turn('The programme has excellent content.', 380)
            self.assertEqual((p.scripted_text, p.move_id, a.director.snapshot()),
                             (q.scripted_text, q.move_id, b.director.snapshot()))

    def test_late_cross_stage_discarded_proposals_and_overflow_cannot_change_behavior(self):
        e = self.engine()
        p = e.plan_turn('What time could you study?', 10)
        envelope = copy.deepcopy(e.staged_facts.contexts[p.turn])
        e.reply_lost(p)
        self.assertFalse(e.apply_judge({'schema': 1}, p.turn, envelope=envelope))
        self.assertLessEqual(len(e.staged_facts.mailbox), 4)
        e = self.engine()
        p = e.plan_turn('What time could you study?', 10)
        e.record_spoken(p, p.scripted_text)
        text = 'Your timetable can be accommodated through a recovery slot.'
        p = e.plan_turn(text, 360)
        e.plan_turn('Please continue.', 600)
        e.apply_judge(verdict(text), p.turn)
        e.plan_turn('Please continue.', 610)
        self.assertFalse(any(a.get('behavior_applied') for a in e.staged_facts.answers if a['source'] == 'judge'))
        for i in range(200):
            e.apply_judge({'schema': 1}, i)
        self.assertLessEqual(len(e.staged_facts.mailbox), 4)
        self.assertLessEqual(len(e.staged_facts.contexts), 8)


class SessionJudge(unittest.IsolatedAsyncioTestCase):
    async def test_one_inflight_request_and_terminal_cleanup(self):
        from tests.test_r1_integration import Rig
        with patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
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
        task = rig.interview._staged_judge_task
        self.assertIn(task, rig.interview._background)
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        self.assertTrue(task.cancelled())
        await rig.flush()


if __name__ == '__main__':
    unittest.main()
