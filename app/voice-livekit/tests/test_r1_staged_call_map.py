"""S06 complete HR call map: bounded serialization, transcript references and map-only checks.

Owner decisions (AUTHORITATIVE, M037 roadmap): "better report also a better conversation i need a
balance"; the candidate raising price early is parked and noted for HR: "yes"; made-up offers:
"enrol with a red flag for hr"; the new score is shown next to the current one until real advisors
calibrate it: "yes"; calibration with real advisors: "yes but not now. i will use them to test
after we get this to production".

The serialized maps are pinned in app/api/src/__tests__/fixtures/r1-staged-call-map.json, which the
API parser, staged gate and second-score tests read. Regenerate deliberately with
R1_REGEN_CALL_MAP_FIXTURE=1 when a reviewed worker change alters them. No test reads app/web.
"""
import copy
import json
import os
import unittest
from pathlib import Path

import tests.test_r1_staged_commitment as s05
from r1_content import content_identity
from r1_replies import fidelity_pins, choose_persona, session_facts_event
from r1_roleplay import RolePlayEngine
from r1_personas import resolve_persona
from r1_staged_content import STAGED_LINES
from r1_stages import (
    CALL_MAP_EVENT_KINDS, CALL_MAP_MAX_BYTES, CALL_MAP_MAX_EVENTS, STAGE_ORDER,
    follow_through_read, pricing_feasibility_read, staged_call_map, staged_map_failures,
)

FIXTURE = (Path(__file__).resolve().parents[2] / 'api' / 'src' / '__tests__' / 'fixtures'
           / 'r1-staged-call-map.json')
VERSION = content_identity(True).version


class IndexedCall(s05.Call):
    """An S05 call with transcript rows, as the session writes them (candidate, then learner)."""

    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.index = 40
        self.rows = []

    def say(self, text, *, heard=None, step=30):
        self.index += 1
        self.rows.append(dict(turn_index=self.index, speaker='candidate', phase='roleplay', text=text))
        plan = self.e.plan_turn(text, self.r, turn_index=self.index)
        if plan.scripted_text and not plan.exit_roleplay:
            cut = heard(plan) if heard is not None else None
            spoken = plan.scripted_text if cut is None else cut
            self.index += 1
            self.rows.append(dict(turn_index=self.index, speaker='bot', phase='roleplay', text=spoken))
            self.e.note_learner_row(plan.turn, self.index)
            self.e.record_spoken(plan, spoken, interrupted=cut is not None, r_sec=self.r + 2)
        self.plans.append(plan)
        self.r += step
        return plan

    def call_map(self):
        admin = self.e.admin_log(final=True, r_end=self.r)
        return admin, staged_call_map(admin, VERSION)


def enrolled_call():
    c = IndexedCall()
    c.discovery()
    c.objections()
    c.decision()
    for text in (s05.ASK, 'Great.'):
        c.say(text)
    return c


def early_end_call():
    c = IndexedCall()
    c.discovery()
    while c.stage == 'time':
        c.say(c.tailored('time'))
    c.say(s05.GENERIC)
    return c


def noisy_call():
    """108 exchanges: early price every turn, an invented offer, generic answers, then a close."""
    c = IndexedCall(seed='noisy')
    pushy = ('What would it cost me per month, is the fee $9000?',
             'I can give you a $7,000 price today, and a guaranteed job too.')
    for i in range(108):
        if c.r >= 1500:
            break
        if c.stage in ('discovery', 'time', 'value') and i % 3 != 2:
            c.say(pushy[i % 4 // 2], step=12)
        elif c.stage in ('discovery',):
            c.say(s05.DISCOVERY[i % len(s05.DISCOVERY)], step=12)
        elif c.stage in ('time', 'value', 'pricing'):
            fact = {'time': 'time', 'value': 'value', 'pricing': 'funding'}[c.stage]
            c.say(c.tailored(fact) if i % 5 == 0 else s05.GENERIC, step=12)
        elif c.stage == 'decision_close':
            c.say(c.tailored('decision') if i % 3 else s05.ASK, step=12)
        else:
            c.say('Great.', step=12)
    return c


def _valid_shape(test, m):
    """A compact mirror of the API parser rules (call-map.ts parseMap)."""
    test.assertLessEqual(len(m['events']), CALL_MAP_MAX_EVENTS)
    test.assertLessEqual(len(json.dumps(m, separators=(',', ':'), ensure_ascii=False).encode()),
                         CALL_MAP_MAX_BYTES)
    open_stage, last, seq, intervals = None, -1, 0, {}
    for e in m['events']:
        test.assertGreater(e['seq'], seq)
        seq = e['seq']
        test.assertIn(e['kind'], CALL_MAP_EVENT_KINDS)
        test.assertEqual(list(e)[:6], ['seq', 'kind', 'stage_id', 'r_sec', 's_sec', 'turn_index'])
        if e['kind'] == 'stage_entered':
            test.assertIsNone(open_stage)
            test.assertEqual(STAGE_ORDER.index(e['stage_id']), last + 1)
            last, open_stage = STAGE_ORDER.index(e['stage_id']), e['stage_id']
            intervals[e['stage_id']] = [e, None]
        elif e['kind'] == 'stage_exited':
            test.assertEqual(open_stage, e['stage_id'])
            intervals[e['stage_id']][1] = e
            open_stage = None
        test.assertIn(e['stage_id'], intervals)

    def at_or_after(a, b):
        return (a['r_sec'] >= b['r_sec'] and a['s_sec'] >= b['s_sec']
                and (a['turn_index'] is None or b['turn_index'] is None
                     or a['turn_index'] >= b['turn_index']))
    for e in m['events']:
        start, end = intervals[e['stage_id']]
        test.assertTrue(at_or_after(e, start), e)
        if end is not None:
            test.assertTrue(at_or_after(end, e), e)
    if m['complete']:
        test.assertIsNone(open_stage)
        entered = set(intervals)
        test.assertEqual(sorted(entered | set(m['unreached_stages'])), sorted(STAGE_ORDER))
        test.assertFalse(entered & set(m['unreached_stages']))
        test.assertEqual([f['fact_id'] for f in m['fact_summary']],
                         ['time', 'value', 'funding', 'decision'])
        test.assertEqual([o['family_id'] for o in m['objection_summary']], ['F2', 'F3', 'F1', 'F4'])
        test.assertEqual(len(m['moves']), 8)


def _no_text(test, m, rows):
    blob = json.dumps(m)
    for row in rows:
        if len(row['text']) > 25:
            test.assertNotIn(row['text'][:25], blob)


class Readers(unittest.TestCase):
    def test_score_readers_need_a_check_or_action_and_honour_negation(self):
        self.assertTrue(pricing_feasibility_read('Five hundred a month fits your budget.'))
        self.assertTrue(pricing_feasibility_read('The EMI is 750 for twelve months.'))
        self.assertFalse(pricing_feasibility_read('It is monthly.'))
        self.assertFalse(pricing_feasibility_read("We can't split the total."))
        # Reader r2: sending the enrolment link is the enrolment ask in other words, in a
        # statement as in a question; another concrete action is follow-through.
        self.assertFalse(follow_through_read("I'll send you the enrolment link today."))
        self.assertTrue(follow_through_read("I'll send you the course details today."))
        self.assertTrue(follow_through_read('Let me book the start date for Monday.'))
        self.assertFalse(follow_through_read("I won't send anything yet."))
        self.assertFalse(follow_through_read('That sounds nice.'))


class Serializer(unittest.TestCase):
    def test_full_call_map_is_complete_bounded_referenced_and_text_free(self):
        c = enrolled_call()
        admin, m = c.call_map()
        _valid_shape(self, m)
        _no_text(self, m, c.rows)
        self.assertTrue(m['complete'])
        self.assertFalse(m['truncated'])
        self.assertEqual(m['unreached_stages'], [])
        self.assertEqual(m['enrolment']['outcome'], 'enrolled')
        rows = {r['turn_index']: r for r in c.rows}
        self.assertEqual(rows[m['enrolment']['spoken_turn_index']]['speaker'], 'bot')
        self.assertEqual(rows[m['enrolment']['ask_turn_index']]['text'], s05.ASK)
        for move in m['moves']:
            self.assertIsNone(move['miss_reason'])
            self.assertEqual(rows[move['turn_index']]['speaker'], 'bot')
            self.assertEqual(rows[move['response_turn_index']]['speaker'], 'candidate')
            self.assertGreater(move['response_turn_index'], move['turn_index'])
        for e in m['events']:
            if e['kind'] == 'hint_delivered':
                self.assertEqual(rows[e['turn_index']]['speaker'], 'bot')
            if e['kind'] in ('fact_probed', 'answer_classified', 'enrol_asked'):
                self.assertEqual(rows[e['turn_index']]['speaker'], 'candidate')
        self.assertEqual(staged_map_failures(m), [])
        self.assertEqual(admin['fidelity']['staged_failures'], [])
        self.assertEqual({k: v['status'] for k, v in m['score_evidence'].items()},
                         dict(pricing_path='met', pricing_feasibility='met',
                              follow_through='met', decision_constraint='met'))
        # Deterministic: the same call serializes to the same bytes.
        self.assertEqual(json.dumps(m), json.dumps(enrolled_call().call_map()[1]))

    def test_early_end_is_complete_but_truthfully_partial(self):
        c = early_end_call()
        _, m = c.call_map()
        _valid_shape(self, m)
        self.assertTrue(m['complete'])
        self.assertIn('pricing', m['unreached_stages'])
        self.assertIn('stage_missing:pricing', staged_map_failures(m))
        self.assertIn('stage_delivery_missing:f1', staged_map_failures(m))
        f1 = [x for x in m['moves'] if x['family_id'] == 'F1']
        self.assertEqual({x['miss_reason'] for x in f1}, {'not_reached'})
        self.assertEqual(m['enrolment']['outcome'], 'not_reached')
        last = m['events'][-1]
        self.assertEqual(last['kind'], 'stage_exited')
        self.assertIn(last['exit_reason'], ('candidate_end', 'system_end'))
        f1_summary = next(o for o in m['objection_summary'] if o['family_id'] == 'F1')
        self.assertEqual((f1_summary['fit'], f1_summary['exit_reason']), ('unknown', None))

    def test_noisy_long_call_aggregates_diagnostics_without_losing_score_evidence(self):
        c = noisy_call()
        _, m = c.call_map()
        _valid_shape(self, m)
        self.assertFalse(m['truncated'])
        self.assertTrue(m['complete'])
        kinds = [e['kind'] for e in m['events']]
        self.assertEqual(kinds.count('stage_entered'), 6 - len(m['unreached_stages']))
        self.assertLessEqual(kinds.count('price_parked'), 16)
        self.assertGreater(m['overflow_counts'].get('price_parked', 0), 0)
        self.assertIn('red_flag', kinds)
        flags = {e['code']: e for e in m['events'] if e['kind'] == 'red_flag'}
        self.assertEqual(flags['off_deck_price']['certainty'], 'deck_conflict')
        # Every hint and outcome survives the bound; the summaries stay intact.
        self.assertEqual(len(m['fact_summary']), 4)
        self.assertEqual(len(m['objection_summary']), 4)
        self.assertIn('enrolment_outcome', kinds)

    def test_bound_drops_only_optional_diagnostics_with_exact_counts(self):
        c = noisy_call()
        admin = copy.deepcopy(c.e.admin_log(final=True, r_end=c.r))
        baseline = staged_call_map(admin, VERSION)
        answers = admin['staged_facts']['answers']
        for turn, *_ in admin['staged_trace']['turns']:
            for fact in ('time', 'value', 'funding', 'decision'):
                for source in ('rule', 'judge'):
                    # Reader r2: a judge reading that disagrees with a rule tailored reading of
                    # the same turn withholds that credit, so the judge's noise here is
                    # report-only positives, which never decide a summary or a score credit.
                    answers.append(dict(turn=turn, fact_id=fact, source=source,
                                        fit='generic' if source == 'rule' else 'tailored',
                                        behavior_applied=False, span=[0, 4]))
        m = staged_call_map(admin, VERSION)
        _valid_shape(self, m)
        self.assertFalse(m['truncated'])
        self.assertGreater(m['overflow_counts']['answer_classified'], 0)
        required = ('stage_entered', 'stage_exited', 'hint_delivered', 'objection_surface',
                    'objection_test', 'fact_probed', 'fact_revealed', 'enrolment_outcome',
                    'enrol_asked', 'objection_resolved', 'pricing_branch_selected')
        count = lambda mm, kind: sum(1 for e in mm['events'] if e['kind'] == kind)  # noqa: E731
        for kind in required:
            self.assertEqual(count(m, kind), count(baseline, kind), kind)
        first_flags = {e['code'] for e in baseline['events'] if e['kind'] == 'red_flag'}
        self.assertEqual({e['code'] for e in m['events'] if e['kind'] == 'red_flag'}, first_flags)
        for key in ('fact_summary', 'moves', 'enrolment', 'score_evidence'):
            self.assertEqual(m[key], baseline[key], key)

    def test_unmapped_learner_rows_degrade_to_nulls_never_an_invalid_map(self):
        c = s05.Call()
        c.discovery()
        c.say('Is the fee $9000?')
        admin = c.e.admin_log(final=True, r_end=c.r)
        m = staged_call_map(admin, VERSION)
        _valid_shape(self, m)
        for e in m['events']:
            if e['kind'] == 'price_parked':
                self.assertFalse(e['parking_spoken'])
                self.assertIsNone(e['reply_turn_index'])

    def test_insufficient_opportunity_posts_no_fabricated_stages(self):
        e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True,
                           pickup_s=2000, roleplay_cap_sec=2055)
        e.plan_turn('Hello?', 1, turn_index=3)
        m = staged_call_map(e.admin_log(final=True, r_end=5), VERSION)
        _valid_shape(self, m)
        self.assertEqual(m['events'], [])
        self.assertEqual(m['unreached_stages'], list(STAGE_ORDER))
        self.assertLessEqual(m['budget']['usable_r'], 60)

    def test_session_facts_row_carries_the_map_and_legacy_rows_stay_exact(self):
        c = enrolled_call()
        admin = c.e.admin_log(final=True, r_end=c.r)
        pins = fidelity_pins(choose_persona({}, seed='s06'), staged=True)
        row = session_facts_event(admin, pins, roleplay_seconds=c.r)
        self.assertEqual(row['payload']['roleplay_mode'], 'staged_v1')
        self.assertEqual(row['payload']['call_map'], staged_call_map(admin, VERSION))
        legacy = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=False)
        legacy.note_learner_row(1, 2)  # a no-op outside staged mode
        legacy.plan_turn('Hello there, how are you?', 5, turn_index=1)
        log = legacy.admin_log(final=True, r_end=10)
        self.assertNotIn('staged_trace', log)
        self.assertNotIn('staged_failures', log['fidelity'])
        legacy_row = session_facts_event(log, fidelity_pins(choose_persona({}, seed='s06')),
                                         roleplay_seconds=10)
        self.assertNotIn('call_map', legacy_row['payload'])
        self.assertNotIn('roleplay_mode', legacy_row['payload'])

    def test_a_failed_serialization_posts_the_startup_map_never_a_fabricated_one(self):
        c = enrolled_call()
        admin = c.e.admin_log(final=True, r_end=c.r)
        broken = copy.deepcopy(admin)
        broken['staged_schedule']['delivered'] = 'corrupt'  # the serializer raises on it
        pins = fidelity_pins(choose_persona({}, seed='s06'), staged=True)
        row = session_facts_event(broken, pins, roleplay_seconds=c.r)['payload']
        self.assertEqual(row['call_map'], dict(schema=1, mode='staged_v1', content_version=VERSION,
                                               complete=False, truncated=False, events=[]))
        self.assertEqual(row['roleplay_seconds'], round(float(c.r), 1))

    def test_an_objection_answer_always_follows_its_audible_surface(self):
        # S06 review: a candidate row read before the learner raised the objection (the
        # turn the stage changed on) is not an answer to it, so it can never be the answer
        # HR sees or the second score credits.
        for make in (enrolled_call, early_end_call, noisy_call):
            _, m = make().call_map()
            for row in m['objection_summary']:
                if row['answer_turn_index'] is not None:
                    self.assertIsNotNone(row['surface_turn_index'], (make.__name__, row))
                    self.assertGreater(row['answer_turn_index'], row['surface_turn_index'],
                                       (make.__name__, row))

    def test_a_staged_call_without_an_engine_record_posts_the_startup_map(self):
        # S06 review: role-play entered but no candidate turn planned (admin is None). The
        # final row must still say staged and incomplete, never a pins-only row the API reads
        # as a conflicting (invalid) runtime.
        pins = fidelity_pins(choose_persona({}, seed='s06'), staged=True)
        row = session_facts_event(None, pins, roleplay_seconds=4)['payload']
        self.assertEqual(row['roleplay_mode'], 'staged_v1')
        self.assertEqual(row['call_map'], dict(schema=1, mode='staged_v1', content_version=VERSION,
                                               complete=False, truncated=False, events=[]))
        legacy = session_facts_event(None, fidelity_pins(choose_persona({}, seed='s06')),
                                     roleplay_seconds=4)['payload']
        self.assertNotIn('call_map', legacy)
        self.assertNotIn('roleplay_mode', legacy)

    def test_parking_lines_match_the_api_gate_constants(self):
        fixture = json.loads(FIXTURE.read_text(encoding='utf-8'))
        self.assertEqual(fixture['parking_lines'],
                         [STAGED_LINES['ST-PRICE-PARK'], STAGED_LINES['ST-PRICE-PARK-AGAIN']])


class Fixture(unittest.TestCase):
    def test_serialized_maps_match_the_cross_language_fixture(self):
        built = {}
        for name, make in (('enrolled', enrolled_call), ('early_end', early_end_call),
                           ('noisy', noisy_call)):
            c = make()
            _, m = c.call_map()
            built[name] = dict(turns=c.rows, map=m, map_failures=staged_map_failures(m))
        data = dict(
            note=('Generated by app/voice-livekit/tests/test_r1_staged_call_map.py; synthetic '
                  'advisor text only. Regenerate with R1_REGEN_CALL_MAP_FIXTURE=1.'),
            pins=dict(content_sha256=content_identity(True).sha256, content_version=VERSION),
            parking_lines=[STAGED_LINES['ST-PRICE-PARK'], STAGED_LINES['ST-PRICE-PARK-AGAIN']],
            scenarios=built)
        text = json.dumps(data, indent=1, ensure_ascii=False) + '\n'
        if os.environ.get('R1_REGEN_CALL_MAP_FIXTURE') == '1':
            FIXTURE.write_text(text, encoding='utf-8', newline='\n')
        self.assertEqual(json.loads(FIXTURE.read_text(encoding='utf-8')), json.loads(text))


if __name__ == '__main__':
    unittest.main()
