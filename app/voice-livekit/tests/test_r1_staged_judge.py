"""S04 fenced, one-turn-late, bounded advisory evidence; no remote calls."""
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

    def test_generic_judge_cannot_erase_rule_fit_and_echo_positive_cannot_add_it(self):
        e = self.engine()
        p = e.plan_turn('When can you study?', 10)
        e.record_spoken(p, p.scripted_text)
        text = "Let's build a weekend catch-up plan around your evenings."
        p = e.plan_turn(text, 360)
        e.apply_judge(verdict(text, fit='generic'), p.turn)
        e.plan_turn('Please continue.', 370)
        self.assertTrue(e.staged_facts.tailored_at(p.turn, 'time'))
        e = self.engine()
        p = e.plan_turn('When can you study?', 10)
        e.record_spoken(p, p.scripted_text)
        text = p.scripted_text
        p = e.plan_turn(text, 360)
        e.apply_judge(verdict(text), p.turn)
        e.plan_turn('Please continue.', 370)
        self.assertFalse(e.staged_facts.tailored_at(p.turn, 'time'))

    def test_near_cap_four_probe_spans_bool_offsets_and_final_snapshot_are_safe(self):
        text = '🙂 What time can you study? What learning have you tried? What is your budget? Who decides?'
        probes = {fact: {'value': 'yes', 'span': [2, len(text)]}
                  for fact in ('time', 'value', 'funding', 'decision')}
        raw = {'schema': 1, 'asked_fact': probes}
        self.assertIsNotNone(parse_staged_judge_output(json.dumps(raw), text, tuple(probes), None))
        for span in ([True, 4], [-1, 4], [4, 3], [0, len(text) + 1], [0.0, 4]):
            raw['asked_fact']['time']['span'] = span
            self.assertIsNone(parse_staged_judge_output(raw, text, tuple(probes), None))
        # Near the cap: four probes plus one answer still fit the 300-token budget;
        # anything longer is treated as clipped/oversize, with no repair call.
        from r1_tracker import STAGED_JUDGE_MAX_CHARS
        raw['asked_fact']['time']['span'] = [2, len(text)]
        full = dict(raw, answer={'fit': 'unsure'})
        self.assertLess(len(json.dumps(full)), STAGED_JUDGE_MAX_CHARS)
        self.assertIsNotNone(parse_staged_judge_output(json.dumps(full), text, tuple(probes), None))
        padded = json.dumps(full) + ' ' * STAGED_JUDGE_MAX_CHARS
        self.assertIsNone(parse_staged_judge_output(padded, text, tuple(probes), None))
        e = self.engine()
        p = e.plan_turn('When can you study?', 10)
        frozen = e.staged_facts.snapshot(final=True)
        self.assertFalse(e.apply_judge({'schema': 1}, p.turn))
        self.assertEqual(e.staged_facts.snapshot(), frozen)

    def test_unsure_mailbox_observation_never_claims_behavior_credit(self):
        e = self.engine()
        p = e.plan_turn('Please explain your concern.', 360)
        e.apply_judge({'schema': 1, 'asked_fact': {}, 'answer': {'fit': 'unsure'}}, p.turn)
        e.plan_turn('Please continue.', 370)
        self.assertFalse(e.staged_facts.judge_observations[-1]['behavior_applied'])

    def test_delayed_probe_is_not_assisted_by_its_own_reply_hint(self):
        e = self.engine()
        p = e.plan_turn('The programme has useful features.', 10)
        e.record_spoken(p, p.scripted_text)
        text = 'Which responsibilities leave room for a new commitment?'
        p = e.plan_turn(text, 20)
        self.assertEqual(p.line_id, 'ST-HINT-time-1')
        e.record_spoken(p, p.scripted_text)
        raw = {'schema': 1, 'asked_fact': {'time': {'value': 'yes', 'span': [0, len(text)]}}}
        e.apply_judge(raw, p.turn)
        e.plan_turn('Please continue with your concern.', 30)
        self.assertEqual(e.staged_facts.records['time']['discovery_source'], 'unprompted')

    def test_answer_without_an_active_objection_does_not_void_valid_probes(self):
        # Review S04: in discovery there is no active objection; an answer section
        # there is unknown, and the separately evidenced probe still counts.
        text = 'Which responsibilities fill your evenings?'
        probe = {'time': {'value': 'yes', 'span': [0, len(text)]}}
        for answer in ({'fit': 'not_answered', 'fact_id': 'time', 'span': [0, 5]},
                       {'fit': 'generic', 'fact_id': None, 'span': [0, 5]},
                       {'fit': 'not_answered'}):
            result = parse_staged_judge_output({'schema': 1, 'asked_fact': probe, 'answer': answer},
                                               text, ('time', 'value', 'decision'), None)
            self.assertIsNotNone(result, answer)
            self.assertEqual(result.asked_fact, {'time': (0, len(text))})
            self.assertEqual((result.fit, result.span), ('unknown', None))
        # A positive fit with no active objection is still unsupported.
        self.assertIsNone(parse_staged_judge_output(
            {'schema': 1, 'asked_fact': probe,
             'answer': {'fit': 'tailored', 'fact_id': 'time', 'span': [0, 5]}},
            text, ('time',), None))
        from r1_staged_content import STAGED_JUDGE_SYSTEM
        self.assertIn('active_fact is null', STAGED_JUDGE_SYSTEM)


class JudgedEngagement(unittest.TestCase):
    """D3: a confident, validated judge positive for turn N becomes an engagement act when turn
    N+1 is planned (one turn late), never on reply N; unsure, missing and timed-out judges leave
    the engagement record exactly as the rules made it (design sections 2 and 6)."""

    TEXT = 'Your evenings with the kids stay protected; anything missed moves to Sunday.'

    def tracker(self):
        from r1_tracker import StagedFactTracker
        t = StagedFactTracker(resolve_persona('p1_career_switcher', variant='v1'))
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        return t

    def judged_turn(self, t, raw):
        t.observe_candidate(self.TEXT, turn=2, stage_id='time')
        self.assertNotEqual(t.classify_answer(self.TEXT, 'time'), 'tailored')  # the rules miss it
        self.assertIsNone(t.observe_engagement(self.TEXT, turn=2))
        t.capture_judge(self.TEXT, turn=2, stage_id='time', family_id='F2', last_learner_turn=1,
                        content_version='v')
        t.enqueue_judge(raw, 2)
        self.assertEqual(t.engagement, [])  # the fast verdict cannot touch reply 2
        t.observe_candidate('Okay, go on.', turn=3, stage_id='time')
        t.drain_judge(next_turn=3, stage_id='time')

    def test_a_confident_late_tailored_verdict_is_a_meaningful_act_for_its_turn(self):
        t = self.tracker()
        self.judged_turn(t, verdict(self.TEXT))
        self.assertEqual([(a['turn'], a['kind'], a['fact_id'], a['constraint'])
                          for a in t.engagement], [(2, 'plan', 'time', True)])
        self.assertTrue(t.answered_tailored('time'))
        # Idempotent: the same verdict again, or a duplicate drain, adds nothing.
        t.enqueue_judge(verdict(self.TEXT), 2)
        t.drain_judge(next_turn=3, stage_id='time')
        self.assertEqual(len(t.engagement), 1)

    def test_unsure_missing_timeout_generic_and_stale_verdicts_add_no_act(self):
        for raw in (None, '{', {'schema': 1, 'asked_fact': {}, 'answer': {'fit': 'unsure'}},
                    verdict(self.TEXT, fit='generic')):
            t = self.tracker()
            self.judged_turn(t, raw)
            self.assertEqual(t.engagement, [], raw)
        t = self.tracker()
        t.observe_candidate(self.TEXT, turn=2, stage_id='time')
        t.capture_judge(self.TEXT, turn=2, stage_id='time', family_id='F2', last_learner_turn=1,
                        content_version='v')
        t.observe_candidate('Okay, go on.', turn=3, stage_id='time')
        t.drain_judge(next_turn=3, stage_id='time')
        t.enqueue_judge(verdict(self.TEXT), 2)  # arrives after turn 3 began: report only
        t.observe_candidate('Right.', turn=4, stage_id='time')
        t.drain_judge(next_turn=4, stage_id='time')
        self.assertEqual(t.engagement, [])


if __name__ == '__main__':
    unittest.main()
