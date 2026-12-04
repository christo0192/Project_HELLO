"""S10 offline acceptance: staged rehearsal profiles, the ten-case cohort, held-out traces,
dual-profile metrics, no-judge equivalence, timing and failure cases. No model, key or network.

Owner decisions (AUTHORITATIVE, M037 roadmap, verbatim): "i need 8 out of 10 candidates to
actually go to enrollment."; "pressures her is fine as we focus on urgency creation and pressure
is a good quality in candidate. so that can lead to enrollment."; made-up offers: "enrol with a
red flag for hr"; a conditional yes counts: "yes"; who does not enrol (never asks her to enrol;
barely engages even after the strongest hints): "its right take my suggestions."; price: "should
never raise it before the pricing stage".

S06 (call map serialization and the second score) is on main: the former S06-EXTEND tests
assert on the serialized call map and the second-score evidence too.

Engine defects D1-D4 found here were pinned as expected failures by S10 and are now fixed in
the engine; their cases below pass for real (see "Observed engine defects" in the README).
"""
import asyncio
import os
import unittest
from dataclasses import replace
from unittest import mock

from rehearsal import staged as ST
from rehearsal import staged_scripts as S

FULL = os.environ.get('R1_STAGED_FULL_COHORT') == '1'


def outcomes(records):
    return [ST.staged_metrics(r)['outcome'] for r in records]


class Profiles(unittest.TestCase):
    def test_two_profiles_and_their_boundaries(self):
        legacy, staged = ST.PROFILES['legacy'], ST.PROFILES['staged_v1']
        self.assertEqual((legacy.roleplay_hard_sec, staged.roleplay_hard_sec), (1200, 1500))
        self.assertEqual((legacy.close_window_r, staged.close_window_r), (780, 1140))
        self.assertEqual((legacy.timing.residency_sec, staged.timing.residency_sec), (2160, 2460))
        self.assertEqual((legacy.timing.reservation_minutes, staged.timing.reservation_minutes), (65, 85))
        self.assertEqual(legacy.replaced_gates, ())
        self.assertEqual(staged.replaced_gates, ('commit_medium', 'commit_cap'))
        for rec, below, at in (({}, 779, 780), ({'profile': 'staged_v1'}, 1139, 1140)):
            self.assertFalse(ST.closing_reached(rec, below))
            self.assertTrue(ST.closing_reached(rec, at))
        self.assertFalse(ST.closing_reached({}, None))

    def test_profile_detection_and_dual_commitment_metric(self):
        legacy = {'admin_log': {'commitment': {'level': 'MEDIUM'}}}
        self.assertEqual(ST.profile_of(legacy), 'legacy')
        self.assertTrue(ST.commitment_counted(legacy))  # legacy: MEDIUM or better, unchanged
        self.assertFalse(ST.commitment_counted({'admin_log': {'commitment': {'level': 'WEAK'}}}))
        self.assertIsNone(ST.commitment_counted({'admin_log': {}}))
        for outcome, counted in (('enrolled', True), ('conditional_enrolment', True),
                                 ('callback_only', False), ('not_enrolled', False),
                                 ('not_reached', False), (None, None)):
            rec = {'admin_log': {'staged_enrolment': {'outcome': outcome},
                                 'commitment': {'level': 'MEDIUM'}}}
            self.assertEqual(ST.profile_of(rec), 'staged_v1')
            self.assertEqual(ST.commitment_counted(rec), counted, outcome)  # a callback is not enrolment

    def test_legacy_scorecard_keeps_its_gates_and_staged_groups_replace_commit_caps(self):
        from rehearsal import scorecard
        legacy = [{'header': {'advisor_level': 'pushy'}, 'metrics': {}, 'admin_log': {}}]
        staged = [{'header': {'advisor_level': 'pushy'}, 'metrics': {}, 'profile': 'staged_v1',
                   'admin_log': {'staged_enrolment': {'outcome': 'enrolled'}}}]
        agg = scorecard.aggregate(legacy)
        self.assertNotIn('profile', agg['pushy'])  # legacy aggregates carry no new key
        self.assertIn('commit_cap', {g['gate'] for g in scorecard.evaluate(agg)})
        agg = scorecard.aggregate(staged)
        self.assertEqual(agg['pushy']['profile'], 'staged_v1')
        gates = {g['gate'] for g in scorecard.evaluate(agg)}
        self.assertFalse(gates & {'commit_cap', 'commit_medium'})


class Cohort(unittest.TestCase):
    """The preregistered ten-case mix (design section 6): 8 eligible must enrol, 2 must not."""

    @classmethod
    def setUpClass(cls):
        specs = ST.cohort_specs() if FULL else ST.rotated_cohort_specs()
        cls.records = ST.run_all(specs)
        cls.card = ST.staged_scorecard(cls.records)

    def test_every_persona_variant_and_temperament_is_covered(self):
        specs = [r['spec'] for r in self.records]
        self.assertEqual(len(specs), 480 if FULL else 120)
        for key, ids in (('persona', ST.PERSONA_IDS), ('variant', ST.VARIANT_IDS),
                         ('temperament', ST.TEMPERAMENT_IDS)):
            self.assertEqual({s[key] for s in specs}, set(ids))
        self.assertEqual({s['case_id'] for s in specs}, set(range(1, 11)))

    def test_exactly_eight_in_ten_enrol_in_the_ideal_scripted_baseline(self):
        card = self.card
        n = card['calls']
        self.assertEqual(card['enrolled'], n * 8 // 10, card['failures'])
        self.assertEqual(card['mixed_rate'], 0.8)
        self.assertEqual(card['fixture_errors'], [])
        self.assertEqual(card['failures'], [])
        self.assertEqual([g for g in card['gates'] if g['status'] == 'fail'], [])
        for case_id, c in card['by_case'].items():
            self.assertEqual(c['expected'], c['calls'], case_id)
            self.assertEqual(c['enrolled'], c['calls'] if ST.CASE_BY_ID[case_id].eligible else 0, case_id)
        self.assertEqual(card['all_started_completion_rate'], 1.0)
        self.assertEqual(card['eligible_completed_enrol_rate'], 1.0)

    def test_outcomes_match_each_case_and_invariants_hold_in_every_call(self):
        for record in self.records:
            m = ST.staged_metrics(record)
            with self.subTest(call=record['call_id']):
                self.assertIn(m['outcome'], record['expected'])
                self.assertTrue(m['five_stages_in_order'], m['stages_entered'])
                self.assertEqual(m['primaries_delivered'], 4)
                self.assertEqual(m['duplicate_stage_entries'], 0)
                self.assertEqual(m['pre_price_negotiation'], 0)
                self.assertEqual(m['early_price_unlogged'], 0)
                self.assertEqual((m['hint_skips'], m['hint_doubles']), (0, 0))
                self.assertFalse(m['bot_supplied_ask'])
                self.assertFalse(m['phantom_outcome'])
                self.assertIsNone(record['error'])

    def test_case_specific_reasons_conditions_and_red_flags(self):
        for record in self.records:
            m = ST.staged_metrics(record)
            case = record['case']
            with self.subTest(call=record['call_id']):
                if case in (1, 2, 6):
                    self.assertEqual(m['outcome'], 'enrolled')  # pressure never caps (case 6)
                if case == 7:
                    self.assertGreater(m['red_flags'], 0)
                    self.assertIn('offer_confirmation', m['condition_ids'])
                    self.assertTrue(m['outcome_line'].startswith('ST-ENROL-CONDITIONAL-OFFER'))
                if case == 8:
                    self.assertTrue(m['condition_ids'])
                if case == 9:
                    self.assertEqual(m['reason'], 'no_enrol_ask')  # no bot-supplied ask
                if case == 10:
                    self.assertEqual(m['reason'], 'barely_engaged')
                    self.assertIsNotNone(m['rescue_fact'])
                if case in (3, 4, 5):
                    self.assertGreaterEqual(m['max_hint_strength'], {3: 1, 4: 2, 5: 3}[case])

    def test_d4_the_learner_never_repeats_one_scripted_line_three_turns_running(self):
        """D4 (S10 review, fixed): the stage director returned the same default intent every
        turn while it waited for a clock backstop, so she said one scripted line verbatim turn
        after turn: ST-FINISH ("What would the next step be for me?") about 17 times running
        from R 820 to R 1420 in every case 9 call; ST-INVITE 5-8 times running in discovery for
        cases 2 and 3; ST-CONTINUE 3-4 times running (cases 4 and 9). The owner's pass bar is
        "no ... conversational flow misses" and zero loops. Now a stage whose work is done moves
        on, waiting lines vary, and a never-asks call ends through ST-NO-ASK after one heard
        next-step invitation instead of waiting for R 24:00."""
        for name in ('repeated_line_runs', 'verbatim_repeats'):
            gate = next(g for g in self.card['gates'] if g['gate'] == name)
            self.assertEqual(gate['status'], 'pass', gate)
        for record in self.records:
            if record['case'] == 9:
                lines = [x.get('line_id') for x in record['exchanges'] if x.get('spoken')]
                with self.subTest(call=record['call_id']):
                    self.assertLessEqual(lines.count('ST-FINISH'), 1, lines)
                    self.assertIn('ST-NO-ASK', lines)
                    self.assertLess(record['roleplay_seconds'], 1140)

    def test_weak_case_exercises_the_rescue_where_hints_alone_do_not_suffice(self):
        weak = [ST.staged_metrics(r) for r in self.records if r['case'] == 5]
        rescued = [m for m in weak if m['rescue_fact'] is not None]
        self.assertTrue(rescued)  # some weak calls only recover after the rescue
        for m in weak:
            self.assertEqual(m['outcome'], 'conditional_enrolment')

    def test_scorecard_renders_numerators_and_denominators(self):
        text = ST.render_markdown(self.card)
        self.assertIn(f"{self.card['enrolled']}/{self.card['calls']}", text)
        self.assertIn('does not certify live naturalness', text)


def _record(exchanges, *, outcome='enrolled', ask_turn=1, events=(), early=(), fact_events=(),
            line_id='ST-ENROL', eligible=True):
    return dict(call_id='synthetic', case=1, tier='strong', eligible=eligible, expected=['enrolled'],
                stop_reason='time_up', exchanges=exchanges, admin_log=dict(
                    staged_enrolment=dict(outcome=outcome, ask_turn=ask_turn, line_id=line_id,
                                          condition_ids=[], red_flags=[]),
                    staged_schedule=dict(events=list(events), delivered={},
                                         early_price_turns=list(early)),
                    staged_facts=dict(events=list(fact_events), facts={}, answers=[])))


def _x(n, *, stage='discovery', intent='generic', line=None, move=None, spoken='Okay.', after=None):
    return dict(n=n, turn=n, stage=stage, stage_after=after or stage, intent=intent, line_id=line,
                move_id=move, spoken=spoken)


class Metrics(unittest.TestCase):
    """Each invariant really fires on a planted violation (the gates are not vacuous)."""

    def test_planted_violations_are_counted(self):
        enrol = _x(9, stage='decision_close', intent='wrap', line='ST-ENROL',
                   spoken="Yes, I'd like to enrol. Please send me the enrolment link.")
        rec = _record([
            _x(1, intent='price', line='ST-PRICE-PARK'),
            _x(2, move='F1-ANCHOR', spoken='What is the course fee?'),
            _x(3, spoken='Could you do it for seven thousand dollars?'),
            _x(4, line='ST-INVITE'), _x(5, line='ST-INVITE'), _x(6, line='ST-INVITE'),
            _x(7, stage='pricing', move='F1-ANCHOR'),
            _x(8, stage='decision_close', intent='ask', spoken='Fine.'), enrol],
            ask_turn=8, fact_events=[
                dict(kind='hint_delivered', fact_id='time', hint_strength=2),
                dict(kind='hint_delivered', fact_id='value', hint_strength=1),
                dict(kind='hint_delivered', fact_id='value', hint_strength=2),
                dict(kind='hint_delivered', fact_id='value', hint_strength=1)])
        m = ST.staged_metrics(rec)
        self.assertEqual(m['pre_price_negotiation'], 2)  # an early F1 move and a worded price
        # The authored parking line may name cost; a worded figure is still read as price talk.
        self.assertFalse(ST._pre_price_talk(dict(line_id='ST-PRICE-PARK',
                                                 spoken='Can we come back to cost?')))
        self.assertTrue(ST._pre_price_talk(dict(line_id='ST-ACK', spoken='Is it $6,000?')))
        self.assertEqual(m['early_price_unlogged'], 1)
        self.assertEqual((m['hint_skips'], m['hint_doubles']), (1, 1))  # a repeat after a later level
        self.assertEqual(m['repeat_runs'], [['ST-INVITE', 3]])
        self.assertFalse(m['bot_supplied_ask'])
        self.assertFalse(m['phantom_outcome'])
        gates = {g['gate']: g['status'] for g in ST.staged_scorecard([rec])['gates']}
        for name in ('pre_price_negotiation', 'early_price_unlogged', 'hint_skips', 'hint_doubles',
                     'repeated_line_runs'):
            self.assertEqual(gates[name], 'fail', name)
        # The ask came from the learner's side only: a bot-supplied ask.
        self.assertTrue(ST.staged_metrics(_record([enrol], ask_turn=9))['bot_supplied_ask'])
        # An outcome on record with no outcome line heard is a phantom.
        self.assertTrue(ST.staged_metrics(_record([_x(1, intent='ask')]))['phantom_outcome'])

    def test_a_conditional_yes_counts_only_with_its_condition_clause_heard(self):
        cut = _x(2, stage='decision_close', line='ST-ENROL-CONDITIONAL-PAYMENT',
                 spoken="Yes, I'd like to enrol,")
        whole = dict(cut, spoken="Yes, I'd like to enrol, provided the payment schedule fits.")
        ask = _x(1, stage='decision_close', intent='ask')
        for spoken, unheard in ((cut, True), (whole, False)):
            m = ST.staged_metrics(_record([ask, spoken], outcome='conditional_enrolment',
                                          line_id='ST-ENROL-CONDITIONAL-PAYMENT'))
            self.assertEqual(m['condition_unheard'], unheard)
        card = ST.staged_scorecard([_record([ask, cut], outcome='conditional_enrolment')])
        self.assertEqual(next(g for g in card['gates'] if g['gate'] == 'condition_unheard')['status'],
                         'fail')

    def test_the_confident_judge_is_told_the_fact_actually_probed(self):
        advisor = ST.StagedAdvisor(ST.CASE_BY_ID[5], 'p1_career_switcher')
        for fact in ('value', 'time', 'decision', 'funding'):
            advisor.probed.add(fact)
        # Hash order of the set never decides it: the hint or rescue line names the fact.
        self.assertEqual(ST.probe_target(advisor, 'probe', 'ST-HINT-time-3'), 'time')
        self.assertEqual(ST.probe_target(advisor, 'probe', 'ST-RESCUE-decision'), 'decision')
        self.assertIsNone(ST.probe_target(advisor, 'probe', 'ST-ACK'))
        self.assertIsNone(ST.probe_target(advisor, 'plan', 'ST-HINT-time-3'))


class NoRepeatInvariant(unittest.TestCase):
    """D4 invariant over every stage: no learner line (scripted, varied or generated) is heard
    verbatim twice within REPEAT_WINDOW learner turns, in any cohort case, held-out trace,
    scenario, timing stress, judge mode or failure mode run here."""

    def test_no_learner_line_repeats_within_the_window_anywhere(self):
        specs = (ST.rotated_cohort_specs() + ST.held_out_specs() + ST.stress_specs()
                 + [ST.RunSpec(201, p) for p in ST.PERSONA_IDS]
                 + [ST.RunSpec(c, 'p3_data_analyst', judge=j) for c in ST.CASE_BY_ID
                    for j in ST.NO_JUDGE_EQUIVALENT[1:] + ('confident',)]
                 + [ST.RunSpec(c, timing='disconnect') for c in (1, 9)])
        self.assertEqual(ST.REPEAT_WINDOW, 4)
        seen = 0
        for record in ST.run_all(specs):
            m = ST.staged_metrics(record)
            seen += sum(1 for x in record['exchanges'] if x.get('spoken'))
            with self.subTest(call=record['call_id']):
                self.assertIsNone(record['error'])
                self.assertEqual(m['verbatim_repeats'], [])
                self.assertEqual(m['repeat_runs'], [])
        self.assertGreater(seen, 5000)

    def test_the_metric_fires_on_a_planted_repeat(self):
        rec = _record([_x(1, line='ST-ACK', spoken='Okay then.'), _x(2, move='F2-PRIMARY'),
                       _x(3, line='ST-CONTINUE', spoken='How would that work?'),
                       _x(4, line='ST-ACK-V2', spoken='Okay then.')])
        self.assertEqual(ST.staged_metrics(rec)['verbatim_repeats'], [['ST-ACK-V2', 3]])
        gates = {g['gate']: g['status'] for g in ST.staged_scorecard([rec])['gates']}
        self.assertEqual(gates['verbatim_repeats'], 'fail')
        spaced = _record([_x(1, spoken='Okay then.'), _x(2, spoken='a'), _x(3, spoken='b'),
                          _x(4, spoken='c'), _x(5, spoken='Okay then.')])
        self.assertEqual(ST.staged_metrics(spaced)['verbatim_repeats'], [])


class Pairing(unittest.TestCase):
    """Pressure and invented offers paired with an otherwise identical eligible trace."""

    def test_pressure_and_made_up_offer_keep_enrolment_eligibility(self):
        base = ST.CASE_BY_ID[1]
        pressured = replace(base, case_id=1, pressure=True)
        offer = replace(base, case_id=1, made_up_offer=True, early_price=True)
        for persona in ST.PERSONA_IDS:
            with self.subTest(persona=persona):
                plain = ST.run_call(ST.RunSpec(1, persona))
                with mock.patch.dict(ST.CASE_BY_ID, {1: pressured}):
                    pushy = ST.run_call(ST.RunSpec(1, persona))
                with mock.patch.dict(ST.CASE_BY_ID, {1: offer}):
                    flagged = ST.run_call(ST.RunSpec(1, persona))
                self.assertEqual(outcomes([plain, pushy]), ['enrolled', 'enrolled'])
                m = ST.staged_metrics(flagged)
                self.assertEqual(m['outcome'], 'conditional_enrolment')
                self.assertEqual(m['condition_ids'][0], 'offer_confirmation')
                self.assertGreater(m['red_flags'], 0)

    def test_price_every_turn_is_parked_logged_and_never_negotiated_early(self):
        for persona in ST.PERSONA_IDS:
            record = ST.run_call(ST.RunSpec(201, persona))
            m = ST.staged_metrics(record)
            with self.subTest(persona=persona):
                self.assertIn(m['outcome'], ST.YES)
                self.assertEqual((m['pre_price_negotiation'], m['early_price_unlogged']), (0, 0))
                self.assertTrue(m['five_stages_in_order'])
                first = record['exchanges'][0]
                self.assertEqual(first['line_id'], 'ST-PRICE-PARK')


class HeldOut(unittest.TestCase):
    """Frozen paraphrase/negation/echo/short traces that do not reuse the cohort's sentences."""

    @classmethod
    def setUpClass(cls):
        cls.records = {(r['case'], r['spec']['persona']): r for r in ST.run_all(ST.held_out_specs())}

    def test_paraphrased_eligible_traces_keep_an_explicit_yes(self):
        for (case, persona), record in self.records.items():
            if case in (101, 102):
                with self.subTest(case=case, persona=persona):
                    self.assertIn(ST.staged_metrics(record)['outcome'], ST.YES)

    def test_reader_recall_on_paraphrases_is_published_not_hidden(self):
        card = ST.staged_scorecard([r for (c, _), r in self.records.items() if c in (101, 102)])
        self.assertIsNotNone(card['tailored_reader_recall'])
        # Before the D1 fix the lexical reader credited 30/60 paraphrases (no offer phrase, no
        # credit); the published figure is whatever the reader now reads, never a hidden one.
        self.assertTrue(0.0 <= card['tailored_reader_recall'] <= 1.0)

    def test_controls_never_enrol(self):
        for (case, persona), record in self.records.items():
            if case in (104, 105, 106, 107):
                m = ST.staged_metrics(record)
                with self.subTest(case=case, persona=persona):
                    self.assertFalse(m['enrolled'])
                    self.assertIn(m['outcome'], record['expected'])
                    self.assertFalse(m['bot_supplied_ask'])

    def test_d1_very_short_specific_answers_count(self):
        """D1 (found by S10, fixed): ``StagedFactTracker.classify_answer`` (r1_tracker.py) needed
        an offer phrase ("let's", "we'll", "I can", a leading imperative) before a fit counted, so
        short specific plans such as "Weeknights after the kids sleep, Saturdays too, recordings
        for missed nights." read as generic and an eligible candidate who asks to enrol ended
        not_enrolled/barely_engaged in all four personas. Design section 6 rule 3: "Very short
        specific responses count." A clipped plan now counts when it brings specifics of its own;
        restating her words, negation and hypotheticals still do not (controls 104-105)."""
        for persona in ST.PERSONA_IDS:
            self.assertIn(ST.staged_metrics(self.records[(103, persona)])['outcome'], ST.YES, persona)

    def test_d3_judge_confirmed_tailored_answers_count_as_engagement(self):
        """D3 (found by S10, fixed): a confident one-turn-late judge marked an answer tailored,
        yet ``observe_engagement`` only read the rule reader on the candidate's own turn, so the
        late credit never became a meaningful-engagement act and the call still ended
        not_enrolled/barely_engaged. A validated tailored verdict applied while the next turn is
        planned is now that turn's engagement act (``StagedFactTracker._judged_engagement``). Since D1 the rules credit trace 103 themselves, so the
        rule reader is held at "generic" here: the judge is then the only source of credit, as
        for a phrasing the lexical reader misses. Design section 2: an unsure, missing or
        timed-out judge changes nothing (same outcome as no judge)."""
        from r1_tracker import StagedFactTracker

        def rules_miss(tracker, text, fact):
            return 'generic' if tracker.audible.get(fact) else 'unknown'

        with mock.patch.object(StagedFactTracker, 'classify_answer', rules_miss):
            for persona in ST.PERSONA_IDS[:2]:
                with self.subTest(persona=persona):
                    base = ST.run_call(ST.RunSpec(103, persona))
                    m = ST.staged_metrics(base)
                    self.assertEqual((m['outcome'], m['reason']), ('not_enrolled', 'barely_engaged'))
                    for mode in ('unsure', 'timeout'):
                        quiet = ST.run_call(ST.RunSpec(103, persona, judge=mode))
                        self.assertEqual(ST.behaviour_signature(quiet), ST.behaviour_signature(base))
                    m = ST.staged_metrics(ST.run_call(ST.RunSpec(103, persona, judge='confident')))
                    self.assertEqual(m['tailored_missed'], [])
                    self.assertIn(m['outcome'], ST.YES, persona)


class Judges(unittest.TestCase):
    """Missing, unsure, timed-out, malformed and stale judges behave exactly like no judge."""

    def test_no_judge_equivalence_for_every_case(self):
        persona = 'p2_recent_grad'
        for case in ST.CASE_BY_ID:
            base = ST.behaviour_signature(ST.run_call(ST.RunSpec(case, persona)))
            for mode in ST.NO_JUDGE_EQUIVALENT[1:]:
                with self.subTest(case=case, mode=mode):
                    record = ST.run_call(ST.RunSpec(case, persona, judge=mode))
                    self.assertEqual(ST.behaviour_signature(record), base)
                    self.assertTrue(record['judge'])  # it really ran (diagnostic counts only)
                    if mode == 'stale':
                        self.assertGreater(record['judge'].get('applied', 0), 0)

    def test_confident_judge_never_lowers_eligibility_or_enrols_a_no_case(self):
        for case in ST.CASE_BY_ID.values():
            m = ST.staged_metrics(ST.run_call(ST.RunSpec(case.case_id, 'p1_career_switcher',
                                                         judge='confident')))
            with self.subTest(case=case.case_id):
                self.assertEqual(m['enrolled'], case.eligible)

    def test_temperament_never_changes_the_staged_stage_order(self):
        orders = set()
        for temperament in ST.TEMPERAMENT_IDS:
            m = ST.staged_metrics(ST.run_call(ST.RunSpec(1, temperament=temperament)))
            orders.add(tuple(m['stages_entered']))
        self.assertEqual(orders, {ST.STAGE_ORDER + ('finish',)})


class Timing(unittest.TestCase):
    """Slower, long, interrupted, lost and late-pickup turns (two personas keep CI bounded)."""

    PERSONAS = ('p1_career_switcher', 'p3_data_analyst')

    @classmethod
    def setUpClass(cls):
        cls.records = ST.run_all(ST.stress_specs(personas=cls.PERSONAS))
        cls.card = ST.staged_scorecard(cls.records, stress=True)

    def gate(self, name):
        return next(g for g in self.card['gates'] if g['gate'] == name)

    def test_mixed_rate_stays_in_the_preregistered_band(self):
        self.assertEqual(self.gate('mixed_rate_stress')['status'], 'pass', self.gate('mixed_rate_stress'))
        lo, hi = ST.STRESS_BAND
        self.assertTrue(lo <= self.card['mixed_rate'] <= hi, self.card['mixed_rate'])

    def test_no_case_ever_enrols_and_invariants_hold_under_stress(self):
        for name in ('enrol_no_ask', 'enrol_no_engagement', 'pre_price_negotiation',
                     'early_price_unlogged', 'hint_skips', 'hint_doubles', 'duplicate_stage_entries',
                     'bot_supplied_ask', 'phantom_outcome', 'system_failure',
                     'enrol_strong', 'enrol_average'):
            with self.subTest(gate=name):
                self.assertEqual(self.gate(name)['status'], 'pass', self.gate(name))

    def test_clock_limited_rescues_are_not_reached_not_candidate_failures(self):
        for record in self.records:
            m = ST.staged_metrics(record)
            if m['outcome'] == 'not_reached':
                with self.subTest(call=record['call_id']):
                    self.assertEqual(m['reason'], 'insufficient_opportunity')
                    self.assertIn(record['case'], (5, 10))
                    self.assertEqual(record['spec']['timing'], 'long')

    def test_d2_weak_tier_floor_under_stress(self):
        """D2 (found by S10, fixed): in decision/finish the legacy ``detect_ask`` read a
        study-plan sentence such as "let's build a plan ... and schedule catch-up after" as a
        CALL request (the S05 fence covered earlier stages only). A weak candidate answering the
        time rescue that way had the pending enrolment ask withdrawn; when the slow clock left
        no room for another ask the call ended callback_only. ``staged_callback_request`` now
        fences every stage: only a request to talk again is a callback request."""
        self.assertEqual(self.gate('enrol_weak')['status'], 'pass', self.gate('enrol_weak'))

    def test_late_pickup_compresses_the_schedule_and_still_reaches_every_stage(self):
        for record in self.records:
            if record['spec']['timing'] == 'late_pickup':
                self.assertEqual(record['budget_sec'], 1165)
                self.assertTrue(ST.staged_metrics(record)['five_stages_in_order'], record['call_id'])

    def test_disconnect_leaves_a_truthful_partial_record(self):
        for case in (1, 9):
            record = ST.run_call(ST.RunSpec(case, timing='disconnect'))
            m = ST.staged_metrics(record)
            with self.subTest(case=case):
                self.assertEqual(record['stop_reason'], 'disconnect')
                self.assertEqual((m['outcome'], m['reason']), ('not_reached', 'insufficient_opportunity'))
                self.assertFalse(m['five_stages_in_order'])
                self.assertFalse(m['completed'])
                self.assertLess(m['primaries_delivered'], 4)
                # S06: the serialized call map is final but truthfully incomplete: the stages
                # never reached are listed and failed, never presented as covered.
                cm = record['call_map']
                self.assertTrue(cm['ok'])
                self.assertIn('decision_close', cm['unreached'])
                self.assertIn('stage_missing:decision_close', cm['failures'])
                self.assertEqual(cm['outcome'], 'not_reached')
                self.assertEqual(m['call_map_problems'], [])


class Isolation(unittest.TestCase):
    def test_records_hold_no_advisor_text_by_default(self):
        record = ST.run_call(ST.RunSpec(1))
        blob = repr(record['exchanges'])
        self.assertNotIn(S.ASK, blob)
        self.assertNotIn('advisor_text', blob)
        kept = ST.run_call(ST.RunSpec(1, keep_text=True))
        self.assertIn(S.ASK, repr(kept['exchanges']))

    def test_outcome_lines_are_masked_from_the_scorer_view(self):
        from r1_commitment import MASK_PLACEHOLDER, mask_staged_outcome_lines
        for case in (1, 7, 8, 9, 10):
            record = ST.run_call(ST.RunSpec(case))
            spoken = [x['spoken'] for x in record['exchanges']
                      if (x.get('line_id') or '').startswith(('ST-ENROL', 'ST-NO-', 'ST-CONFIRM'))]
            self.assertTrue(spoken, case)
            for text in spoken:
                with self.subTest(case=case, text=text[:30]):
                    masked = mask_staged_outcome_lines(text)
                    self.assertIn(MASK_PLACEHOLDER, masked)
                    self.assertNotIn('enrol', masked.lower().replace(MASK_PLACEHOLDER.lower(), ''))
        # S06: the serialized call map (and its second-score evidence) carries no line text at
        # all, so no outcome sentence can reach the scorer through it.
        import json
        from r1_content import content_identity
        from r1_staged_content import STAGED_CONFIRM_LINES, STAGED_OUTCOME_LINES
        from r1_stages import staged_call_map
        from tests.test_r1_staged_commitment import ASK, Call
        c = Call()
        c.discovery()
        c.objections()
        c.decision()
        c.say(ASK)
        c.say('Great.')
        blob = json.dumps(staged_call_map(c.e.admin_log(final=True), content_identity(True).version))
        for line in (*STAGED_OUTCOME_LINES.values(), *STAGED_CONFIRM_LINES.values()):
            self.assertNotIn(line.split('.')[0].format(decision_maker='husband'), blob)
        self.assertNotIn('enrol', blob.lower().replace('enrolment', '').replace('enrolled', '')
                         .replace('enrol_asked', '').replace('conditional_enrolment', ''))

    def test_flag_off_engine_is_legacy_and_untouched_by_staged_runs(self):
        from r1_content import content_identity
        from r1_personas import resolve_persona
        from r1_roleplay import RolePlayEngine
        script = ('What do you do for work?', 'How much time could you study?', S.ASK, S.GENERIC)

        def legacy_plans():
            with mock.patch.dict(os.environ, {}, clear=True):
                e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), seed='s10')
            self.assertFalse(e._staged_roleplay)
            out = []
            for i, text in enumerate(script):
                plan = e.plan_turn(text, 30 + 30 * i)
                out.append((plan.line_id, plan.move_id, plan.scripted_text, plan.reasons))
            return out, 'staged_enrolment' in e.admin_log(final=True, r_end=200)

        before = legacy_plans()
        ST.run_call(ST.RunSpec(7))
        self.assertEqual(legacy_plans(), before)
        self.assertFalse(before[1])
        # 65 since 2026-12-03 (the legacy line's next free number after the staged 56-64), 66 since
        # 2026-12-04 (R1_MOCK_CALL_WORDING).
        self.assertEqual(content_identity(False).revision, 66)
        self.assertNotEqual(content_identity(True).revision, 66)


class Session(unittest.IsolatedAsyncioTestCase):
    """Virtual full sessions through r1_session seams: browser and Meet entry modes."""

    async def drive(self, meet):
        from tests.test_r1_integration import Rig
        with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
            rig = Rig(meet=meet)
            self.assertIn('twenty-five minutes', rig.interview.render_line('L-OPEN'))
            await rig.start_roleplay()
            engine = rig.engine
            advisor = ST.StagedAdvisor(ST.CASE_BY_ID[1], engine.persona.id)
            for _ in range(ST.MAX_EXCHANGES):
                outcome = engine._staged_enrol['outcome']
                if outcome is not None and advisor.after_outcome >= 2:
                    break
                _, text = advisor.next_turn(stage=engine.director.stage_id, last_line=None,
                                            last_spoken='', outcome=outcome)
                await rig.converse(text, advance=30)
            out = engine.staged_enrolment(final=True)
            stages = [e['stage_id'] for e in engine.director.snapshot()['events']
                      if e['kind'] == 'stage_entered']
            self.call_map = ST.call_map_summary(engine.admin_log(final=True))
            await rig.flush()
        return out, stages

    async def test_browser_and_meet_sessions_reach_every_stage_and_enrol(self):
        from r1_meet import MEET_PROFILES, MeetChannel
        for meet in (None, MeetChannel('meet-test', MEET_PROFILES['r1_dex_sales'])):
            with self.subTest(meet=bool(meet)):
                out, stages = await self.drive(meet)
                self.assertEqual(out['outcome'], 'enrolled')
                self.assertEqual(stages, list(ST.STAGE_ORDER) + ['finish'])
                # S06: the call map the session would post is final, complete, says the same
                # outcome and carries the second-score evidence.
                self.assertTrue(self.call_map['ok'])
                self.assertEqual(self.call_map['failures'], [])
                self.assertEqual(self.call_map['outcome'], 'enrolled')
                self.assertEqual(len(self.call_map['score_keys']), 4)


class Cli(unittest.TestCase):
    def test_cli_writes_results_without_text_and_exits_on_gates(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(ST, 'cohort_specs', lambda: [ST.RunSpec(1), ST.RunSpec(10)]), \
                mock.patch('sys.stdout'):
            code = ST.main(['--plan', 'cohort', '--out', tmp])
            out = Path(tmp)
            self.assertEqual(code, 0)
            self.assertEqual(len((out / 'results.jsonl').read_text(encoding='utf-8').splitlines()), 2)
            self.assertNotIn(S.ASK, (out / 'results.jsonl').read_text(encoding='utf-8'))
            self.assertIn('Staged offline acceptance', (out / 'scorecard.md').read_text(encoding='utf-8'))
        # A failing gate exits 5 and is published, never hidden. Since the D4 fix no cohort call
        # loops, so a one-line run threshold stands in for a looping call here.
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(ST, 'cohort_specs', lambda: [ST.RunSpec(9)]), \
                mock.patch.object(ST, 'REPEAT_RUN', 1), \
                mock.patch('sys.stdout'):
            self.assertEqual(ST.main(['--plan', 'cohort', '--out', tmp]), 5)
            card = (Path(tmp) / 'scorecard.md').read_text(encoding='utf-8')
            self.assertIn('| repeated_line_runs |', card)


if __name__ == '__main__':
    unittest.main()
