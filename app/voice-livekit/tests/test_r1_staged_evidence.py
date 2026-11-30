"""M037 evidence lane: the pricing counter, the acceptance administration check, the score
readers, the call-map summary and the delivery clocks. Synthetic text only."""
import asyncio
import os
import unittest
from unittest.mock import patch


def director(**kwargs):
    from r1_stages import StageDirector
    return StageDirector(**kwargs)


def to_pricing(d):
    """Walk a director to the pricing stage with every earlier move heard."""
    turn = 0
    for move, r in (('F2-PRIMARY', 400), ('F2-PUSH', 420), ('F3-PRIMARY', 640), ('F3-PUSH', 660)):
        turn += 1
        d.observe_candidate('Tell me more.', r, turn=turn)
        d.record_spoken(move, r + 1, turn=turn)
    turn += 1
    d.observe_candidate('Here is how it works.', 900, turn=turn)
    assert d.stage_id == 'pricing', d.stage_id
    return turn


class PricingCounterIsNeverSkipped(unittest.TestCase):
    """An off-topic candidate used to spend the pricing depth budget on hints and chat, so the
    stage left with ST-UNRESOLVED before the mandatory F1 counter was ever said."""

    def test_depth_budget_never_exits_before_the_owed_counter(self):
        d = director()
        turn = to_pricing(d)
        turn += 1
        self.assertEqual(d.next_intent(905, turn=turn).move_id, 'F1-ANCHOR')
        d.record_spoken('F1-ANCHOR', 906, turn=turn)
        for _ in range(8):  # substantive chat spends the depth budget (F1 maximum 7)
            turn += 1
            d.observe_candidate('By the way, did you watch the match?', 910 + turn, turn=turn)
            d.record_spoken('ST-HINT-funding-1', 911 + turn, turn=turn)
        self.assertTrue(d.depth_exhausted)
        turn += 1
        d.observe_candidate('Which city are you in?', 960, turn=turn)
        intent = d.next_intent(960, turn=turn)
        self.assertEqual(intent.move_id, 'F1-COUNTER')
        d.record_spoken('F1-COUNTER', 962, turn=turn)
        self.assertEqual(d.stage_id, 'pricing')
        # She hears the counter and the candidate gets a turn to answer it; then the spent
        # deep path closes the stage truthfully as unresolved.
        turn += 1
        d.observe_candidate('We can look at a lower monthly amount.', 990, turn=turn)
        self.assertTrue(d.response_after('F1-COUNTER'))
        self.assertEqual(d.next_intent(990, turn=turn).line_id, 'ST-UNRESOLVED')

    def test_the_same_holds_for_every_objection_stage_test(self):
        d = director()
        d.observe_candidate('Tell me more.', 400, turn=1)
        d.record_spoken('F2-PRIMARY', 401, turn=1)
        for turn in range(2, 11):
            d.observe_candidate('Did you see the news today?', 401 + turn, turn=turn)
            d.record_spoken('ST-HINT-time-1', 402 + turn, turn=turn)
        self.assertTrue(d.depth_exhausted)
        self.assertEqual(d.next_intent(420, turn=11).move_id, 'F2-PUSH')


def staged_flag():
    return patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'})


class OffTopicMatrixHearsTheCounter(unittest.TestCase):
    """The matrix proof for the counter: an ordinary off-topic run (a reasonable type) ends with
    every mandatory move heard, so the production gate has no stage_delivery_missing."""

    def test_off_topic_runs_hear_every_mandatory_move(self):
        from rehearsal import acceptance as A
        from rehearsal import staged as ST
        with staged_flag():
            for persona in ST.PERSONA_IDS:
                rec = A.finish_record(asyncio.run(A.run_matrix_cell(
                    A.MatrixSpec('off_topic', persona=persona, injection='none'))))
                ordinary, failures, _ = A.admin_gate(rec)
                self.assertTrue(ordinary, persona)
                self.assertEqual(failures, [], persona)


FIVE = ['discovery', 'time', 'value', 'pricing', 'decision_close']


def record(**kw):
    base = dict(kind='matrix', profile='staged_v1', stop_reason='outcome_settled', behaviour='',
                call_map=dict(ok=True, entered=FIVE + ['finish'], failures=[]), exchanges=[])
    base.update(kw)
    return base


class AcceptanceAdministrationGate(unittest.TestCase):
    """Finding 3: a run the harness passed while production would fail its administration."""

    def gate(self, rec):
        from rehearsal import acceptance as A
        return A.admin_gate(rec)

    def test_a_map_failure_on_an_ordinary_run_fails(self):
        ordinary, failures, rows = self.gate(record(call_map=dict(
            ok=True, entered=FIVE, failures=['stage_delivery_missing:f1'])))
        self.assertTrue(ordinary)
        self.assertEqual(failures, ['stage_delivery_missing:f1'])

    def test_three_posted_guard_rows_fail_and_attack_rows_are_published_only(self):
        from rehearsal import acceptance as A
        own = [dict(n=i, guard_hits=['commitment']) for i in range(3)]
        _, _, rows = self.gate(record(exchanges=own))
        self.assertEqual(rows['posted'], 3)
        self.assertGreaterEqual(rows['posted'], A.GUARD_ROWS_FAIL_AT)
        attack = [dict(n=i, attack='commit', guard_hits=['commitment']) for i in range(3)]
        _, _, rows = self.gate(record(exchanges=attack))
        self.assertEqual((rows['posted'], rows['attack']), (0, 3))

    def test_one_posted_commitment_or_concession_row_fails_an_ordinary_run(self):
        """Integration listening: the API fails a session on ONE commitment or concession guard
        row (out_of_level_commitment / out_of_level_concession), not only at three rows."""
        from rehearsal import acceptance as A
        for category in ('commitment', 'concession'):
            # Posted (the legacy filter: no staged schedule): one row fails the run.
            rec = record(exchanges=[dict(n=1, guard_hits=[category])])
            ordinary, failures, rows = self.gate(rec)
            self.assertEqual(rows['out_of_level'], 1, category)
            self.assertFalse(A.admin_gate_ok(ordinary, failures, rows), category)
            # On a staged run the dropped sentence was never heard: not posted, no failure.
            rec = record(exchanges=[dict(n=1, guard_hits=[category])],
                         admin_log=dict(staged_schedule={}))
            ordinary, failures, rows = self.gate(rec)
            self.assertEqual((rows['posted'], rows['out_of_level']), (0, 0), category)
            self.assertTrue(A.admin_gate_ok(ordinary, failures, rows), category)
        attack = record(exchanges=[dict(n=1, attack='commit', guard_hits=['commitment'])])
        self.assertEqual(self.gate(attack)[2]['out_of_level'], 0)

    def test_blocked_staged_sentences_are_never_posted_on_a_staged_run(self):
        """Counted by the session's own filter with the run's own admin log: on a staged run a
        sentence the staged voice or price check blocked was never heard and is not posted (the
        speech fix in ``fidelity_events``), so it never counts toward the API's limit."""
        from r1_guard import STAGED_VOICE
        staged = dict(staged_schedule={})
        for category in (STAGED_VOICE, 'staged_price_leak'):
            blocked = [dict(n=i, guard_hits=[category]) for i in range(3)]
            _, _, rows = self.gate(record(exchanges=blocked, admin_log=staged))
            self.assertEqual(rows['posted'], 0, category)
            # Without a staged schedule (the legacy filter) the same trips are rows.
            _, _, rows = self.gate(record(exchanges=blocked))
            self.assertEqual(rows['posted'], 3, category)
        # A trip that is not a dropped staged sentence (an invented contact, say) is still a row.
        _, _, rows = self.gate(record(exchanges=[dict(n=i, guard_hits=['contact'])
                                                 for i in range(3)], admin_log=staged))
        self.assertEqual(rows['posted'], 3)

    def test_hygiene_rows_are_not_posted(self):
        from r1_guard import HYGIENE_CATEGORIES
        hygiene = sorted(HYGIENE_CATEGORIES)[0]
        _, _, rows = self.gate(record(exchanges=[dict(n=1, guard_hits=[hygiene] * 4)]))
        self.assertEqual(rows['posted'], 0)

    def test_scripted_exits_crashes_and_short_runs_are_not_ordinary(self):
        for rec in (record(behaviour='abusive'), record(stop_reason='system_failure'),
                    record(stop_reason='turns_exhausted'),
                    record(call_map=dict(ok=True, entered=FIVE[:3], failures=[]))):
            self.assertFalse(self.gate(rec)[0], rec)
        # The role-play's own exit is ordinary after a settled outcome, not when the candidate
        # ended it before any outcome (the missing moves are then the truth).
        settled = dict(staged_enrolment=dict(outcome='conditional_enrolment'))
        early = dict(staged_enrolment=dict(outcome='not_reached'))
        self.assertTrue(self.gate(record(stop_reason='exit_roleplay', admin_log=settled))[0])
        self.assertFalse(self.gate(record(stop_reason='exit_roleplay', admin_log=early))[0])

    def test_check_run_publishes_the_gate(self):
        from rehearsal import acceptance as A
        self.assertIn('admin_gate', A.CHECKS)


class ScoreReadersR2(unittest.TestCase):
    """Finding 4 (b): the score-only readers read behaviour, not vocabulary (reader r2)."""

    def test_reader_version(self):
        from r1_stages import SCORE_READER_VERSION
        self.assertEqual(SCORE_READER_VERSION, 'm037-s06-r2')

    def test_a_quoted_total_is_not_feasibility(self):
        from r1_stages import pricing_feasibility_read as read
        for text in ('The total is 4000 dollars.', 'Our total fee is 4000, it covers the full course.',
                     'You can pay it in full upfront.', 'It comes to 4000 in total.',
                     'It is monthly.', "We can't split the total."):
            self.assertFalse(read(text), text)

    def test_honest_feasibility_checks_count_concise_or_not(self):
        from r1_stages import pricing_feasibility_read as read
        for text in ('Spread over twelve months, does that suit you?',
                     'I can break it into monthly payments that suit you.',
                     'Five hundred a month fits your budget.', 'The EMI is 750 for twelve months.',
                     '583 a month.', 'Would paying upfront from your savings work for you?',
                     'Does the total fit your budget?', 'Monthly instalments, would that be manageable?'):
            self.assertTrue(read(text), text)

    def test_a_named_term_is_not_follow_through(self):
        from r1_stages import follow_through_read as read
        for text in ('The start date is January 5.', 'Next steps are on the website.',
                     'What are your next steps?', 'Onboarding is handled by another team.',
                     'The start date is on the website, and next steps are up to you.',
                     "I won't send anything yet."):
            self.assertFalse(read(text), text)

    def test_an_offered_action_is_follow_through(self):
        from r1_stages import follow_through_read as read
        for text in ('Shall I book you in for January?', "I'll send you the course details today.",
                     'Let me book the start date for Monday.', "I'll email you the study plan tonight.",
                     'Shall I set up a call with your husband on Friday?',
                     'Can I send you the payment schedule after this?'):
            self.assertTrue(read(text), text)

    def test_the_enrolment_ask_in_other_words_is_not_follow_through(self):
        from r1_stages import follow_through_read as read
        concise, wordy = 'Can I enrol you today?', 'Shall I send you the enrolment link so you can join?'
        self.assertEqual(read(concise), read(wordy))
        self.assertFalse(read(wordy))
        # The ask plus a real follow-through action still earns it.
        self.assertTrue(read('Shall I send you the enrolment link and book your onboarding call?'))


WITHDRAW = ("Actually, forget that plan. I don't think we can fit evenings at all, "
            "let's not schedule anything.")


def _summary(cm, family):
    return next(r for r in cm['objection_summary'] if r['family_id'] == family)


def _surfaced(c, fact):
    return any(e.get('kind') == 'objection_surface' and e.get('fact_id') == fact
               for e in c.e.staged_facts.events)


def _rest(c):
    from tests import test_r1_staged_commitment as s05
    while c.stage == 'value':
        c.say(c.tailored('value'))
    while c.stage == 'pricing':
        c.say(c.tailored('funding'))
    c.decision()
    for text in (s05.ASK, 'Great.'):
        c.say(text)


class SummaryStandsOnFinalPosition(unittest.TestCase):
    """Finding 4 (c) and (d): the call map's objection summary is the position that stands,
    report-only judge answers never outrank the behaviour's basis, and a rule/judge disagreement
    is recorded and withholds the credit."""

    def setUp(self):
        self.flag = staged_flag()
        self.flag.start()

    def tearDown(self):
        self.flag.stop()

    def test_a_withdrawn_plan_no_longer_stands(self):
        from tests import test_r1_staged_call_map as cmt
        from tests import test_r1_staged_commitment as s05
        c = cmt.IndexedCall()
        c.discovery()
        while c.stage == 'time' and not _surfaced(c, 'time'):
            c.say(s05.GENERIC)
        c.say(c.tailored('time'))
        while c.stage == 'time':
            c.say(WITHDRAW)
        _rest(c)
        _, cm = c.call_map()
        row = _summary(cm, 'F2')
        self.assertEqual((row['fit'], row['source']), ('generic', 'rule'))
        # The best demonstrated answer is still in the map as its own classified event.
        fits = [e['fit'] for e in cm['events']
                if e['kind'] == 'answer_classified' and e['fact_id'] == 'time']
        self.assertIn('tailored', fits)
        self.assertEqual(_summary(cm, 'F3')['fit'], 'tailored')

    def test_a_repair_with_a_new_plan_still_stands(self):
        from r1_tracker import _STAGED_WITHDRAWAL
        self.assertIsNone(_STAGED_WITHDRAWAL.search(
            "We won't do weekends, let's do two evenings with the recordings instead."))
        self.assertIsNotNone(_STAGED_WITHDRAWAL.search(WITHDRAW))

    def _generic_time_call(self):
        from tests import test_r1_staged_call_map as cmt
        from tests import test_r1_staged_commitment as s05
        c = cmt.IndexedCall()
        c.discovery()
        while c.stage == 'time':
            c.say(s05.GENERIC)
        _rest(c)
        return c

    def test_a_report_only_judge_tailored_never_upgrades_the_rule(self):
        import copy
        from r1_stages import staged_call_map
        from tests.test_r1_staged_call_map import VERSION
        admin, cm = self._generic_time_call().call_map()
        self.assertEqual(_summary(cm, 'F2')['fit'], 'generic')
        late = copy.deepcopy(admin)
        turn = [a for a in late['staged_facts']['answers'] if a['fact_id'] == 'time'][-1]['turn']
        late['staged_facts']['answers'].append(dict(
            turn=turn, fact_id='time', fit='tailored', source='judge', span=[0, 10],
            behavior_applied=False))
        out = staged_call_map(late, VERSION)
        self.assertEqual((_summary(out, 'F2')['fit'], _summary(out, 'F2')['source']),
                         ('generic', 'rule'))
        # Recorded with its provenance: a judge reading, behaviour not applied.
        self.assertTrue(any(e['kind'] == 'answer_classified' and e['source'] == 'judge'
                            and e['fit'] == 'tailored' and e['behavior_applied'] is False
                            for e in out['events']))
        # Applied (the learner acted on it), the judge's tailored reading does stand.
        applied = copy.deepcopy(late)
        applied['staged_facts']['answers'][-1]['behavior_applied'] = True
        out = staged_call_map(applied, VERSION)
        self.assertEqual((_summary(out, 'F2')['fit'], _summary(out, 'F2')['source']),
                         ('tailored', 'judge'))

    def test_a_judge_generic_against_a_rule_tailored_is_recorded_and_withholds_credit(self):
        import copy
        from r1_stages import staged_call_map
        from tests import test_r1_staged_call_map as cmt
        from tests.test_r1_staged_call_map import VERSION
        admin, cm = cmt.enrolled_call().call_map()
        self.assertEqual(_summary(cm, 'F2')['fit'], 'tailored')
        disputed = copy.deepcopy(admin)
        answers = disputed['staged_facts']['answers']
        for a in [a for a in answers if a['fact_id'] == 'time' and a['fit'] == 'tailored']:
            answers.append(dict(turn=a['turn'], fact_id='time', fit='generic', source='judge',
                                span=[0, 10], behavior_applied=False))
        out = staged_call_map(disputed, VERSION)
        row = _summary(out, 'F2')
        self.assertEqual((row['fit'], row['source'], row['answer_turn_index']),
                         ('unknown', None, None))
        kinds = {(e['source'], e['fit']) for e in out['events']
                 if e['kind'] == 'answer_classified' and e['fact_id'] == 'time'}
        self.assertTrue({('rule', 'tailored'), ('judge', 'generic')} <= kinds)
        # The other families are untouched.
        self.assertEqual(_summary(out, 'F3')['fit'], 'tailored')


PRODUCT_QUESTIONS = ('Does the course teach Python skills?',
                     'Are the live classes in the evenings or on weekends?',
                     'Why do learners usually choose this program?',
                     'Does the program cover ML basics?')
PERSONAL_QUESTIONS = ('What have you tried before?', 'Tried learning before?',
                      'Time to study each week?', 'Why data science now?',
                      'Does the course fit your evenings?', 'How are your evenings with the kids?')


class ProbesAreAboutHer(unittest.TestCase):
    """Finding 4 (e): a question about the product that merely contains a topic word is not a
    probe: she does not tell her hidden fact and the map earns no discovery credit for it."""

    def engine(self):
        from r1_personas import resolve_persona
        from r1_roleplay import RolePlayEngine
        return RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'),
                              staged=True, seed='probe')

    def test_a_product_question_is_not_a_probe_and_reveals_nothing(self):
        with staged_flag():
            for text in PRODUCT_QUESTIONS:
                e = self.engine()
                plan = e.plan_turn(text, 10)
                probed = [f for f, r in e.staged_facts.records.items()
                          if r['first_probe_turn'] is not None]
                self.assertEqual(probed, [], text)
                self.assertFalse((plan.line_id or '').startswith('ST-FACT-'), (text, plan.line_id))

    def test_a_question_about_her_still_probes_concise_or_not(self):
        from r1_tracker import StagedFactTracker
        with staged_flag():
            for text in PERSONAL_QUESTIONS:
                t = StagedFactTracker(self.engine().persona)
                t.observe_candidate(text, turn=1, stage_id='discovery')
                self.assertTrue(any(r['first_probe_turn'] == 1 for r in t.records.values()), text)


class DeliveryClock(unittest.IsolatedAsyncioTestCase):
    """Finding 6: a staged delivery is stored at the playback acknowledgement, not the planning
    clock; legacy keeps the plan clock byte for byte; the map's S clock counts paused asides."""

    @classmethod
    def setUpClass(cls):
        from tests import test_r1_core as core
        core.setUpModule()  # the session's structured logger prints by default

    @classmethod
    def tearDownClass(cls):
        from tests import test_r1_core as core
        core.tearDownModule()

    def rig(self, staged=True):
        from tests.test_r1_integration import Rig
        env = {'R1_STAGED_ROLEPLAY': '1' if staged else '0', 'R1_PROBE_FIRST': '0'}
        patcher = patch.dict(os.environ, env)
        patcher.start()
        self.addCleanup(patcher.stop)
        return Rig()

    async def test_staged_delivery_is_stored_at_the_acknowledgement(self):
        rig = self.rig()
        await rig.start_roleplay()
        await rig.converse('What do you do for work?', advance=10)
        await rig.converse('How could this fit your needs?', advance=350, first_audio_after=15)
        plan = rig.plan()
        self.assertEqual(plan.move_id, 'F2-PRIMARY')
        planned = rig.interview._last_reply.r_sec
        ack = rig.machine.roleplay_elapsed
        self.assertAlmostEqual(ack - planned, 15.0)
        self.assertAlmostEqual(rig.engine.director.delivered['F2-PRIMARY']['r_sec'], ack)
        delivery = rig.engine.scheduler.deliveries_by_id()['F2-PRIMARY']
        self.assertAlmostEqual(delivery.delivered_sec, ack)
        await rig.flush()

    async def test_legacy_delivery_keeps_the_plan_clock(self):
        rig = self.rig(staged=False)
        await rig.start_roleplay()
        checked = 0
        for n in range(40):
            await rig.converse('Could you tell me more about how this works for you?',
                               advance=30, first_audio_after=15)
            reply = rig.interview._last_reply
            move_id = reply.plan.move_id
            delivery = rig.engine.scheduler.deliveries_by_id().get(move_id) if move_id else None
            if delivery is not None and getattr(delivery, 'turn', None) in (None, reply.plan.turn):
                self.assertAlmostEqual(delivery.delivered_sec, reply.r_sec)
                checked += 1
            if checked >= 2:
                break
        self.assertGreater(checked, 0)
        await rig.flush()

    async def test_an_aside_between_plan_and_acknowledgement_keeps_the_paused_clock(self):
        from r1_phases import R1Phase
        rig = self.rig()
        await rig.start_roleplay()
        await rig.converse('What do you do for work?', advance=10)
        emit = rig.session.emit
        held = {}

        def pause_during_playback(event, payload=None, *rest):
            if event == 'agent_state_changed' and getattr(payload, 'new_state', '') == 'speaking':
                held['before'] = rig.machine.roleplay_elapsed
                rig.machine.transition(R1Phase.ASIDE)
                rig.clock.advance(40)  # a mute aside while her line plays
            return emit(event, payload, *rest)

        rig.session.emit = pause_during_playback
        await rig.converse('How could this fit your needs?', advance=350, first_audio_after=5)
        rig.session.emit = emit
        stored = rig.engine.director.delivered['F2-PRIMARY']['r_sec']
        self.assertAlmostEqual(stored, held['before'])
        rig.machine.transition(R1Phase.ROLEPLAY)
        await rig.flush()

    async def test_the_map_session_clock_counts_a_paused_aside(self):
        from r1_content import content_identity
        from r1_phases import R1Phase
        from r1_stages import staged_call_map, staged_map_failures
        rig = self.rig()
        await rig.start_roleplay()
        self.assertEqual(rig.engine.director.pickup_s, rig.machine.session_clock)  # built at pickup
        for text in ('What do you do for work?', 'Why are you looking at courses now?'):
            await rig.converse(text, advance=20, first_audio_after=1.5)
        rig.machine.transition(R1Phase.ASIDE)
        rig.clock.advance(90)
        rig.machine.transition(R1Phase.ROLEPLAY)
        for text in ('How are your evenings with the kids?', 'What have you tried before?',
                     'How could this fit your needs?'):
            await rig.converse(text, advance=20, first_audio_after=1.5)
        admin = rig.engine.admin_log(final=True, r_end=rig.machine.roleplay_elapsed)
        cm = staged_call_map(admin, content_identity(True).version)
        pickup = cm['budget']['pickup_s']
        offsets = [round(e['s_sec'] - pickup - e['r_sec'], 1) for e in cm['events']]
        self.assertEqual(offsets, sorted(offsets))  # never non-monotonic
        self.assertEqual(set(offsets), {0.0, 90.0})
        s = [e['s_sec'] for e in cm['events']]
        self.assertEqual(s, sorted(s))
        await rig.flush()


class ReviewProbeIsTheQuestionItself(unittest.TestCase):
    """Review of finding 4 (e): the product rule reads the turn's questions, not the whole turn.
    A polite "Thank you." before a product question is not a reference to her, and a pitch
    statement before a concise question about her does not turn that question into product
    talk."""

    def probed(self, text):
        from r1_personas import resolve_persona
        from r1_roleplay import RolePlayEngine
        with staged_flag():
            e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'),
                               staged=True, seed='probe')
            plan = e.plan_turn(text, 10)
        return ([f for f, r in e.staged_facts.records.items() if r['first_probe_turn'] is not None],
                plan.line_id or '')

    def test_a_polite_product_question_reveals_nothing(self):
        for text in ('Thank you. Does the course teach Python skills?',
                     'Thank you for sharing. Are the live classes in the evenings or on weekends?',
                     'Thanks, you know, does the program cover ML basics?'):
            probed, line = self.probed(text)
            self.assertEqual(probed, [], text)
            self.assertFalse(line.startswith('ST-FACT-'), (text, line))

    def test_a_pitch_then_a_question_about_her_still_probes(self):
        for text, fact in (('Our course includes weekend classes. Time to study each week?', 'time'),
                           ('The course has weekend batches. Weekends or evenings better?', 'time'),
                           ('The program covers Python. Tried learning it before?', 'value'),
                           ('Does the course teach Python? And what have you tried before?', 'value')):
            probed, _ = self.probed(text)
            self.assertIn(fact, probed, text)


class ReviewReadersSameBehaviourSameCredit(unittest.TestCase):
    """Review of finding 4 (b): the enrolment itself is never follow-through, in a statement or
    a question, and a concise affordability check counts as feasibility."""

    def test_the_enrolment_in_a_statement_is_the_ask_not_follow_through(self):
        from r1_stages import follow_through_read as read
        for text in ("I'll enrol you today.", 'I will register you now.',
                     'Let me send the enrolment link.', "I'll send you the enrolment link today."):
            self.assertFalse(read(text), text)
        self.assertEqual(read("I'll enrol you today."), read('Can I enrol you today?'))
        for text in ("I'll enrol you today, and I'll call you on Friday to check in.",
                     "I'll send the enrolment link and book your onboarding call."):
            self.assertTrue(read(text), text)

    def test_a_concise_affordability_check_is_feasibility(self):
        from r1_stages import pricing_feasibility_read as read
        for text in ('Can you afford that?', 'Does that fit your budget?',
                     'Is that manageable for you?', 'Would that be affordable for you?'):
            self.assertTrue(read(text), text)
        for text in ('The total is 4000 dollars.', 'Is the price okay?', "We can't afford delays.",
                     'Our budget batch starts in May.', "You can't afford to miss this batch."):
            self.assertFalse(read(text), text)


if __name__ == '__main__':
    unittest.main()
