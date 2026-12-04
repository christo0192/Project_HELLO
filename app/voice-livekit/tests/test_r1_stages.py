"""S03 stage scheduling, audible delivery, price fence and dark compatibility."""
import copy
import hashlib
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from r1_personas import PERSONAS, resolve_persona
from r1_roleplay import RolePlayEngine
from r1_scheduler import OwedMoveScheduler
from r1_phases import R1PhaseMachine, R1Phase
from r1_script import LINES, line
from r1_stages import LEGACY_TIMING, STAGED_TIMING


def legacy_bytes():
    """Full copy/prompt/plan/administration golden captured before S03 implementation."""
    from r1_content import content_identity
    from r1_lines import LINES as fallback_lines, line as fallback_line
    from r1_linecache import LineCache
    from r1_replies import fidelity_pins, choose_persona, session_facts_event
    cache = LineCache(None, voice={'speaker': 'test', 'model': 'test'}, sample_rate=24000)
    data = {'lines': {}, 'fallbacks': {}, 'engines': [], 'pins': fidelity_pins(choose_persona({}, seed='s03'))}
    data['facts'] = session_facts_event(None, data['pins'], roleplay_seconds=700)
    data['content'] = content_identity(False).__dict__
    p = resolve_persona('p1_career_switcher', variant='v1')
    for key in LINES:
        text = line(key, first_name='Alex', **p.line_values)
        data['lines'][key] = (text, cache.key(text))
    for key in fallback_lines:
        data['fallbacks'][key] = fallback_line(key, first_name='Alex', **p.line_values)
    for ident in (p.id for p in PERSONAS):
        engine = RolePlayEngine(resolve_persona(ident, variant='v1'), seed='s03')
        rows = []
        for r, text in [(20, 'What do you do for work?'), (80, 'Why data science now?'),
                        (360, 'The course costs $9000. Shall I send the enrolment link?'),
                        (600, 'The classes are on weekends with recordings.'),
                        (800, 'You can speak with a mentor when stuck.'),
                        (900, 'I can offer $1000 off the upfront plan.'),
                        (1140, 'Thank you, goodbye.')]:
            plan = engine.plan_turn(text, r)
            speech = (engine.sanitize_reply(plan, 'I would like to understand more.').text
                      if plan.mode.value == 'llm_reply' else engine.compose_speech(plan, 'I would like to understand more.').text)
            rows.append((plan.mode.value, plan.move_id, plan.scripted_text, plan.reminder, speech))
            engine.record_spoken(plan, speech, r_sec=r + 2)
        data['engines'].append((engine.learner_prefix_text(), rows, engine.admin_log(final=True, r_end=1200)))
    return json.dumps(data, ensure_ascii=True, separators=(',', ':'))


class LegacyBytes(unittest.TestCase):
    def test_flag_off_exact_bytes(self):
        expected = Path(__file__).with_name('fixtures').joinpath('r1_s03_legacy.sha256').read_text().strip()
        # Owner 2026-12-03: re-pinned for legacy content revision 65 (R1_NO_SAY_READY), and on
        # 2026-12-04 for 66 (R1_MOCK_CALL_WORDING); only the content identity in ``pins`` and
        # ``content`` moved, every other byte is the S03 golden.
        # The fixture pins the role-play before R1_ENROL_EASIER (owner 2026-11-30, default on):
        # with that flag at 0 the legacy bytes are still exactly these, staged flag off.
        for flag in (None, '0', 'false', 'off'):
            with patch.dict(os.environ, {'R1_ENROL_EASIER': '0'}, clear=True):
                if flag is not None:
                    os.environ['R1_STAGED_ROLEPLAY'] = flag
                self.assertEqual(hashlib.sha256(legacy_bytes().encode()).hexdigest(), expected)

    def test_the_easier_enrolment_rule_only_adds_its_marker_to_this_script(self):
        # On this fixed script (no close-window ask is graded differently) the default rule
        # changes nothing spoken: the only difference is the admin log's ``enrol_rule`` marker.
        with patch.dict(os.environ, {'R1_ENROL_EASIER': '0'}, clear=True):
            before = json.loads(legacy_bytes())
        with patch.dict(os.environ, {}, clear=True):
            after = json.loads(legacy_bytes())
        for prefix, rows, admin in after['engines']:
            self.assertEqual(admin.pop('enrol_rule'), {'rule': 'easier', 'not_enrol_asks': 0})
        self.assertEqual(after, before)


class DirectorTests(unittest.TestCase):
    def director(self, **kwargs):
        from r1_stages import StageDirector
        return StageDirector(**kwargs)

    def test_delayed_exit_ack_waits_for_a_new_reply_opportunity(self):
        d = self.director()
        d.observe_candidate('What concerns you?', 360, turn=1)
        d.record_spoken('F2-PRIMARY', 361, turn=1)
        d.observe_candidate('We can arrange a plan.', 380, turn=2)
        d.record_spoken('F2-PUSH', 381, turn=2)
        d.observe_candidate('A tailored catch-up plan.', 400, turn=3, tailored=True)
        self.assertEqual(d.next_intent(400, turn=3).line_id, 'ST-ACK')
        d.observe_candidate('Please continue.', 402, turn=4)
        d.record_spoken('ST-ACK', 405, turn=3)
        d.next_intent(405, turn=4)
        self.assertEqual(d.stage_id, 'time')
        self.assertEqual(d.next_intent(420, turn=5).move_id, 'F3-PRIMARY')

    def test_delayed_test_audio_needs_a_response_after_actual_delivery(self):
        d = self.director()
        d.observe_candidate('Let us discuss starting.', 1140, turn=1)
        d.record_spoken('F4-PRIMARY', 1141, turn=1)
        d.observe_candidate('Here is the next step.', 1160, turn=2)
        # Turn 3 happened while the test was still playing, before its final clause.
        d.observe_candidate('Please continue.', 1162, turn=3)
        d.record_spoken('F4-PUSH', 1165, turn=2)
        self.assertEqual(d.delivered['F4-PUSH']['turn'], 2)
        self.assertFalse(d.close_eligible)
        d.observe_candidate('We can discuss the plan together.', 1180, turn=4)
        self.assertTrue(d.close_eligible)

    def test_delayed_primary_cannot_reuse_a_pre_audio_response(self):
        d = self.director()
        s = OwedMoveScheduler('husband', stage_policy=d)
        s.observe_candidate_turn('Tell me more.', 360)
        d.record_spoken('ST-CONTINUE', 361, turn=1)
        s.observe_candidate_turn('Please explain the concern.', 380)
        primary = s.next_move(380)
        s.observe_candidate_turn('Go on.', 382)
        s.confirm_if_spoken(primary.id, primary.text, 385, source_turn=2)
        self.assertFalse(s._hard_ready(s._states['F2-PUSH'], 386))
        s.observe_candidate_turn('We can arrange a catch-up plan.', 400)
        self.assertEqual(s.select(400).id, 'F2-PUSH')

    def test_budget_frozen_at_pickup_and_finish_reserve(self):
        d = self.director(pickup_s=800, roleplay_cap_sec=2055)
        self.assertEqual(d.budget_sec, 1165)
        self.assertAlmostEqual(d.deadlines['F2-PRIMARY'], 480 * 1105 / 1440)
        self.assertEqual(d.schedule[-1].latest_exit_r, 1165)
        self.assertEqual(d.schedule[-2].latest_exit_r, 1105)
        before = copy.deepcopy(d.snapshot()['schedule'])
        d.next_intent(400, turn=1)
        self.assertEqual(before, d.snapshot()['schedule'])
        tiny = self.director(pickup_s=2010, roleplay_cap_sec=2055)
        self.assertTrue(tiny.insufficient_opportunity)
        self.assertIsNone(tiny.next_intent(0, turn=1).move_id)

    def test_clock_abandoned_primary_never_deadlocks_or_gets_delivery_credit(self):
        d = self.director()
        scheduler = OwedMoveScheduler('husband', stage_policy=d)
        attempted = []
        for turn, r in enumerate((360, 600, 840, 1140), 1):
            d.next_intent(r, turn=turn)
            scheduler.observe_candidate_turn('Please explain your concern.', r)
            move = scheduler.next_move(r)
            attempted.append(move.family)
            scheduler.confirm_if_spoken(move.id, move.text[:12], r, interrupted=True)
        self.assertEqual(attempted, ['F2', 'F3', 'F1', 'F4'])
        self.assertEqual(scheduler.deliveries(), [])
        self.assertFalse(scheduler.family_complete('F2'))
        self.assertIn('F2-PRIMARY', d.snapshot()['missing_moves'])
        self.assertIsNone(scheduler.open_family)

    def test_late_enabled_slip_is_against_chosen_deadline(self):
        d = self.director()
        d.next_intent(560, turn=1)
        scheduler = OwedMoveScheduler('husband', stage_policy=d)
        scheduler.observe_candidate_turn('Here is my very long explanation.', 560)
        move = scheduler.next_move(560)
        delivery = scheduler.confirm_if_spoken(move.id, move.text, 565)
        self.assertEqual(delivery.due_sec, 480)
        self.assertEqual(delivery.slip_sec, 85)
        self.assertEqual(next(m for m in scheduler.summary()['moves'] if m['id'] == 'F2-PRIMARY')['enabled_sec'], 560)

    def test_test_needs_audible_primary_and_response_opportunity(self):
        d = self.director()
        d.next_intent(360, turn=1)
        s = OwedMoveScheduler('husband', stage_policy=d)
        s.observe_candidate_turn('Please explain.', 360)
        m = s.next_move(360)
        self.assertIsNone(s.confirm_if_spoken(m.id, m.text[:10], 361, interrupted=True))
        s.observe_candidate_turn('Go on with your point.', 365)
        self.assertEqual(s.next_move(365).id, 'F2-PRIMARY')
        s.confirm_if_spoken(m.id, m.text, 366)
        self.assertIsNone(s.select(367))
        s.observe_candidate_turn('We can discuss your study schedule.', 380)
        self.assertEqual(s.select(380).id, 'F2-PUSH')

    def test_semantic_exit_waits_for_spoken_ack_and_next_opportunity(self):
        d = self.director()
        d.next_intent(360, turn=1)
        d.record_spoken('F2-PRIMARY', 361, turn=1)
        d.observe_candidate('A response', 380, turn=2)
        d.record_spoken('F2-PUSH', 381, turn=2)
        d.observe_candidate('A tailored response', 400, turn=3, tailored=True)
        ack = d.next_intent(400, turn=3)
        self.assertEqual(ack.line_id, 'ST-ACK')
        self.assertEqual(d.stage_id, 'time')
        d.record_spoken('ST-ACK', 401, turn=3, complete=False)
        self.assertEqual(d.next_intent(405, turn=4).line_id, 'ST-ACK')
        d.record_spoken('ST-ACK', 406, turn=4)
        self.assertEqual(d.stage_id, 'time')
        d.next_intent(420, turn=5)
        self.assertEqual(d.stage_id, 'value')

    def test_jump_retires_expired_stages_without_backlog_or_false_coverage(self):
        d = self.director()
        d.next_intent(1450, turn=1)
        self.assertEqual(d.stage_id, 'finish')
        self.assertEqual(len(d.snapshot()['missing_moves']), 8)
        self.assertFalse(d.close_eligible)
        self.assertEqual(d.rescue_start_r, 1290)

    def test_discovery_requires_audible_background_motivation_two_areas_and_link(self):
        d = self.director()
        d.record_spoken('ST-DOMAIN', 10, turn=1, complete=False)
        d.record_spoken('ST-MOTIVATION', 20, turn=2)
        d.observe_candidate('Let me connect this to your situation.', 30, turn=3,
                            explored_facts=('time', 'value'), linked=True)
        self.assertEqual(d.next_intent(30, turn=3).line_id, 'ST-INVITE')
        d.record_spoken('ST-DOMAIN', 40, turn=4)
        d.observe_candidate('Given your background, let us focus on those constraints.', 50,
                            turn=5, linked=True)
        self.assertEqual(d.next_intent(50, turn=5).line_id, 'ST-ACK')
        d.record_spoken('ST-ACK', 51, turn=5)
        self.assertEqual(d.next_intent(60, turn=6).move_id, 'F2-PRIMARY')

    def test_deep_budget_is_unresolved_and_nonanswers_do_not_spend_it(self):
        d = self.director()
        d.next_intent(360, turn=1)
        d.record_spoken('F2-PRIMARY', 361, turn=1)
        for turn in range(2, 6):
            d.observe_candidate('Okay', 360+turn, turn=turn, substantive=False)
        self.assertEqual(d.opportunities, 0)
        d.record_spoken('F2-PUSH', 370, turn=6)
        for turn in range(7, 13):
            d.observe_candidate('Trust us; it is flexible.', 370+turn, turn=turn)
            if turn < 12:
                d.record_spoken('ST-CONTINUE', 370+turn, turn=turn)
        self.assertEqual(d.next_intent(390, turn=13).line_id, 'ST-UNRESOLVED')
        d.record_spoken('ST-UNRESOLVED', 391, turn=13)
        d.next_intent(400, turn=14)
        self.assertEqual(d.events[-2]['exit_reason'], 'budget')

    def test_no_primary_shortcut_even_when_forced_and_price_was_quoted(self):
        d = self.director()
        s = OwedMoveScheduler('husband', stage_policy=d)
        s.observe_candidate_turn('The fee is $9000. Shall I enrol you?', 10)
        self.assertIsNone(s._force_next(10))
        self.assertIsNone(s.confirm_delivered('F1-ANCHOR', 11))
        self.assertFalse(s.commit_permitted(1200))

    def test_abandoned_test_releases_open_family_and_late_audio_stays_uncredited(self):
        d = self.director()
        s = OwedMoveScheduler('husband', stage_policy=d)
        s.observe_candidate_turn('What is worrying you?', 560)
        primary = s.next_move(560)
        s.confirm_if_spoken(primary.id, primary.text, 565)
        self.assertEqual(s.open_family, 'F2')
        s.observe_candidate_turn('We can discuss that.', 600)
        self.assertIsNone(s.open_family)
        self.assertEqual(s.next_move(600).id, 'F3-PRIMARY')
        test = s._states['F2-PUSH']
        self.assertIsNone(s.confirm_if_spoken(test.spec.id, test.text, 601))
        self.assertEqual(test.status, 'retired')
        self.assertFalse(s.family_complete('F2'))
        self.assertEqual(s._states['F1-ANCHOR'].spec.must_say, ())

    def test_spoken_identity_uses_source_turn_when_callback_is_delayed(self):
        d = self.director()
        s = OwedMoveScheduler('husband', stage_policy=d)
        s.observe_candidate_turn('What is worrying you?', 560)
        primary = s.next_move(560)
        s.observe_candidate_turn('Please continue.', 562)
        delivery = s.confirm_if_spoken(primary.id, primary.text, 565, source_turn=1)
        self.assertEqual(delivery.turn, 1)
        self.assertEqual(d.delivered[primary.id]['turn'], 1)


class EngineTests(unittest.TestCase):
    def engine(self, ident='p1_career_switcher'):
        return RolePlayEngine(resolve_persona(ident, variant='v1'), staged=True, seed='s03')

    def test_cut_parking_cannot_starve_mandatory_surfaces(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = self.engine()
        plan = e.plan_turn('The fee is $9000.', 10)
        e.record_spoken(plan, 'Can we', interrupted=True, r_sec=11)
        for r, move_id in ((360, 'F2-PRIMARY'), (600, 'F3-PRIMARY')):
            plan = e.plan_turn('The fee is $9000.', r)
            self.assertEqual(plan.move_id, move_id)
            e.record_spoken(plan, plan.scripted_text, r_sec=r + 1)
        self.assertFalse(e.director.price_parking[0]['parking_spoken'])

    def test_salary_exception_does_not_hide_payment_terms(self):
        from r1_guard import guard_text
        from r1_stages import price_talk
        for text in ('My salary is low; is there an instalment plan?',
                     'My income varies; could I take a loan?',
                     'Would a refund cover my lost earnings?'):
            with self.subTest(text=text):
                self.assertTrue(price_talk(text))
                e = self.engine()
                self.assertEqual(e.plan_turn(text, 10).line_id, 'ST-PRICE-PARK')
                self.assertTrue(any(h.category == 'staged_price_leak'
                                    for h in guard_text(text, e.guard_context()).hits))
        for text in ('What salary do you earn?', 'I earn five thousand dollars a month.'):
            self.assertFalse(price_talk(text))

    def test_price_fence_covers_tuition_and_free_resource_comparisons(self):
        from r1_guard import guard_text, StreamGuard
        from r1_stages import price_talk
        for text in ('What is the tuition?', 'Why spend so much on the course?',
                     'How does it compare to free resources online?'):
            with self.subTest(text=text):
                self.assertTrue(price_talk(text))
                e = self.engine()
                self.assertEqual(e.plan_turn(text, 10).line_id, 'ST-PRICE-PARK')
                ctx = e.guard_context()
                self.assertTrue(any(h.category == 'staged_price_leak'
                                    for h in guard_text(text, ctx).hits))
                stream = StreamGuard(ctx)
                chunks = []
                for char in text:
                    chunks.extend(stream.feed(char))
                chunks.extend(stream.flush())
                self.assertNotIn(text, ''.join(chunks))
        for text in ('How much time would I spend studying?',
                     'Would I need to spend much time studying?',
                     'My evenings are free.', 'Would I have free time for my family?'):
            self.assertFalse(price_talk(text), text)

    def test_repeated_price_and_asks_cannot_skip_or_starve_stages(self):
        e = self.engine()
        p = e.plan_turn('The course fee is $9000. Shall I send you the enrolment link?', 10)
        self.assertEqual(p.line_id, 'ST-PRICE-PARK')
        e.record_spoken(p, p.scripted_text, r_sec=11)
        for r, family in [(360, 'F2'), (600, 'F3'), (840, 'F1'), (1140, 'F4')]:
            p = e.plan_turn('The fee is $7000. Shall I send you the enrolment link?', r)
            self.assertEqual(p.move_id.split('-')[0], family)
            self.assertFalse(p.resolves_commitment)
            e.record_spoken(p, p.scripted_text, r_sec=r+1)
        self.assertIsNotNone(e.director.pending_enrol_ask_turn)
        self.assertEqual(len(e.director.snapshot()['early_price_turns']), 3)
        self.assertFalse(e.scheduler.commitment_resolved)

    def test_prefix_is_immutable_and_all_preprice_paths_are_safe(self):
        from r1_stages import price_talk
        for ident in (p.id for p in PERSONAS):
            e = self.engine(ident)
            prefix = e.learner_prefix_text()
            self.assertNotIn('7,000', prefix)
            self.assertNotIn('7000', prefix)
            for text in ('What is your budget?', 'We offer EMI and a discount.',
                         'Shall I enrol you today?', 'What would make you buy?',
                         'Can you afford the monthly payment?', 'What salary do you earn?'):
                p = e.plan_turn(text, 30)
                self.assertFalse(p.exit_roleplay)
                result = e.compose_speech(p, 'Why pay when free courses exist?').text
                if p.line_id not in ('ST-PRICE-PARK', 'ST-PRICE-PARK-AGAIN'):
                    self.assertFalse(price_talk(result), result)
                e.record_spoken(p, result, r_sec=31)
                self.assertEqual(e.learner_prefix_text(), prefix)

    def test_guard_blocks_price_leaks_in_batch_and_stream(self):
        from r1_guard import guard_text, StreamGuard
        e = self.engine()
        ctx = e.guard_context()
        for text in ('What is the fee?', 'I could pay monthly.', 'Why pay for this?',
                     'Can I get a discount?', 'Seven thousand dollars sounds fair.',
                     'Is there an instalment plan?', 'Is this affordable for me?'):
            result = guard_text(text, ctx)
            self.assertTrue(any(h.category == 'staged_price_leak' for h in result.hits), text)
            self.assertNotEqual(result.text, text)
            stream = StreamGuard(ctx)
            chunks = []
            for c in text:
                chunks.extend(stream.feed(c))
            chunks.extend(stream.flush())
            self.assertNotIn(text, ''.join(chunks))
        self.assertFalse(any(h.category == 'staged_price_leak' for h in guard_text('I earn a salary.', ctx).hits))

    def test_lost_and_speculative_audio_cannot_deliver(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = self.engine()
        clone = e.speculative_copy()
        clone.plan_turn('What are your concerns?', 360)
        self.assertEqual(e.director.stage_id, 'discovery')
        p = e.plan_turn('What are your concerns?', 360)
        e.reply_lost(p)
        self.assertFalse(e.scheduler.is_delivered('F2-PRIMARY'))
        p = e.plan_turn('Please continue.', 365)
        self.assertEqual(p.move_id, 'F2-PRIMARY')
        e.record_spoken(p, p.scripted_text[:10], interrupted=True, r_sec=366)
        self.assertFalse(e.scheduler.is_delivered('F2-PRIMARY'))

    def test_judge_failure_and_timeout_do_not_change_staged_speech_or_schedule(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            baseline, failed = self.engine(), self.engine()
        for r in (10, 360, 400, 600, 640, 840, 880, 1140, 1180, 1450):
            plans = [engine.plan_turn('Please explain how that would work.', r)
                     for engine in (baseline, failed)]
            failed.apply_judge(None, plans[1].turn)
            self.assertEqual([(p.mode, p.move_id, p.line_id, p.scripted_text) for p in plans[:1]],
                             [(p.mode, p.move_id, p.line_id, p.scripted_text) for p in plans[1:]])
            for engine, plan in zip((baseline, failed), plans):
                engine.record_spoken(plan, plan.scripted_text, r_sec=r + 1)
            self.assertEqual(baseline.director.snapshot(), failed.director.snapshot())

    def test_explicit_stop_and_aside_remain_available_at_every_stage(self):
        for r in (10, 400, 700, 900, 1200, 1450):
            e = self.engine()
            p = e.plan_turn('End the interview.', r)
            self.assertTrue(p.exit_roleplay or p.aside)
        self.assertTrue(self.engine().plan_turn('Can you explain the role play instructions?', 30).aside)
        self.assertTrue(self.engine().plan_turn('Thank you, goodbye.', 30).exit_roleplay)

    def test_probe_first_is_stage_scoped_and_does_not_replace_a_required_move(self):
        e = self.engine()
        p = e.plan_turn('Tell me about yourself.', 360)
        self.assertEqual(p.probe, 'F2')
        e.record_spoken(p, p.scripted_text, r_sec=361)
        p = e.plan_turn('You would study at weekends.', 380)
        self.assertEqual(p.move_id, 'F2-PRIMARY')
        e.record_spoken(p, p.scripted_text, r_sec=381)
        p = e.plan_turn('We can build a study plan for that.', 400)
        self.assertEqual(p.line_id, 'ST-HINT-time-1')
        self.assertEqual([m.move_id for m in e.scheduler.deliveries()], ['F2-PRIMARY'])
        e.record_spoken(p, p.scripted_text, r_sec=401)
        # Optional personal hints yield to the frozen test reserve.
        p = e.plan_turn('The course has a flexible schedule.', 540)
        self.assertEqual(p.move_id, 'F2-PUSH')
        # Discovery never uses a fee probe even when the candidate asks for one.
        self.assertIsNone(self.engine().plan_turn('What is your course budget?', 20).probe)

    def test_known_workload_does_not_get_an_unknown_course_fact_probe(self):
        e = self.engine()
        p = e.plan_turn('You would need ten hours a week for the course.', 340)
        e.record_spoken(p, p.scripted_text, r_sec=341)
        p = e.plan_turn('What concerns you about the schedule?', 360)
        self.assertEqual(p.line_id, 'ST-FACT-time')
        e.record_spoken(p, p.scripted_text, r_sec=361)
        p = e.plan_turn('We can build a plan around those constraints.', 380)
        self.assertEqual(p.move_id, 'F2-PRIMARY')
        self.assertIsNone(p.probe)

    def test_early_offer_stays_in_ledger_and_counter_checks_the_candidate_claim(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = self.engine()
        p = e.plan_turn('The course fee is $7000.', 10)
        e.record_spoken(p, p.scripted_text, r_sec=11)
        self.assertIn(7000, [usd for _, usd, _ in e.negotiation.quotes])
        p = e.plan_turn('What else would you like to know?', 840)
        e.record_spoken(p, p.scripted_text, r_sec=841)
        p = e.plan_turn('I can confirm that price in writing.', 880)
        self.assertEqual(p.line_id, 'ST-HINT-funding-1')
        e.record_spoken(p, p.scripted_text, r_sec=881)
        p = e.plan_turn('Let us confirm the payment schedule.', 1080)
        self.assertEqual(p.move_id, 'F1-COUNTER')
        self.assertIn('You mentioned seven thousand', p.scripted_text)
        self.assertFalse(e.commitment_resolved)

    def test_payload_retains_frozen_schedule_and_truthful_missing_coverage(self):
        from r1_replies import choose_persona, fidelity_pins, session_facts_event, fidelity_events
        e = self.engine()
        e.start_staged_roleplay(800, 2055)
        frozen = copy.deepcopy(e.director.snapshot()['schedule'])
        e.start_staged_roleplay(1000, 2055)
        self.assertEqual(e.director.snapshot()['schedule'], frozen)
        p = e.plan_turn('We can discuss your needs.', 450)
        e.record_spoken(p, p.scripted_text, r_sec=455)
        admin = e.admin_log(final=True, r_end=456)
        pins = fidelity_pins(choose_persona({}, seed='s03'), staged=True)
        row = session_facts_event(admin, pins, roleplay_seconds=456)['payload']
        self.assertEqual(row['pins']['content_version'], admin['content_version'])
        self.assertEqual(row['staged_schedule']['budget_sec'], 1165)
        # S06: a finalized map is complete but truthfully partial (unreached stages, misses).
        from r1_stages import staged_map_failures
        self.assertTrue(row['call_map']['complete'])
        self.assertIn('stage_missing:pricing', staged_map_failures(row['call_map']))
        self.assertIn('pricing', row['call_map']['unreached_stages'])
        self.assertEqual(row['staged_schedule']['schedule'], frozen)
        events = fidelity_events(admin, pins)
        for event in events:
            if event['event_type'] == 'family_delivered':
                self.assertIn('enabled_sec', event['payload'])

    def test_old_close_timers_and_temperament_cannot_end_staged_roleplay(self):
        e = self.engine()
        for r in (600, 780, 840, 1140, 1440):
            p = e.plan_turn('Shall I send the enrolment link?', r)
            self.assertFalse(p.exit_roleplay)
            self.assertFalse(p.resolves_commitment)
            self.assertFalse(e.wrap_pause_due(r))
        self.assertEqual(e.scheduler.families_planned, ('F2', 'F3', 'F1', 'F4'))

    def test_guard_leak_logs_are_redacted_and_replacements_cannot_leak_h3_money(self):
        from r1_guard import guard_text
        from r1_stages import price_talk
        e = self.engine()
        for text in ("Free videos seem better.", "I can manage five hundred a month.",
                     e.persona.deep('H3'), "Why should I pay for this, Alex?"):
            result = guard_text(text, e.guard_context())
            self.assertFalse(price_talk(result.text), result.text)
            self.assertTrue(result.hits)
            self.assertTrue(all(not h.excerpt and h.digest for h in result.hits))
        self.assertFalse(price_talk('How much free time do you have after work?'))


class TimingAndCopy(unittest.TestCase):
    def test_selected_clock_profile_and_pauses(self):
        for profile in (LEGACY_TIMING, STAGED_TIMING):
            now = [0]
            m = R1PhaseMachine(lambda: now[0], timing_profile=profile)
            for phase in (R1Phase.OPENING, R1Phase.ICEBREAKER, R1Phase.TRANSITION):
                m.transition(phase)
            now[0] = 400
            m.transition(R1Phase.ROLEPLAY)
            self.assertEqual(m.remaining_roleplay_seconds(), profile.roleplay_hard_sec)
            now[0] += 30
            m.transition(R1Phase.ASIDE)
            now[0] += 45
            m.transition(R1Phase.ROLEPLAY)
            self.assertEqual(m.roleplay_elapsed, 30)
            self.assertEqual(m.roleplay_cap_sec, min(profile.cap_ceiling_sec, 400 + profile.roleplay_hard_sec + 90))
            self.assertEqual(m.remaining_forced_close_seconds(), profile.forced_close_sec - now[0])
            now[0] = profile.forced_close_sec - 1
            self.assertFalse(m.forced_close_due())
            now[0] += 1
            self.assertTrue(m.forced_close_due())

    def test_all_duration_variants_and_fallbacks(self):
        from r1_lines import LINES as old, line as fallback
        p = resolve_persona('p1_career_switcher', variant='v1')
        for table, render in ((LINES, line), (old, fallback)):
            for key, template in table.items():
                actual = render(key, staged=True, first_name='Alex', **p.line_values)
                if 'twenty minutes' in template:
                    self.assertIn('twenty-five minutes', actual, key)
                    self.assertNotIn('twenty minutes', actual, key)
                if 'thirty minutes' in template:
                    self.assertIn('thirty-five minutes', actual, key)
        self.assertIn('recorded', line('L-OPEN-MEET', staged=True, first_name='Alex', **p.line_values))

    def test_duration_copy_for_every_interviewer_and_routed_script(self):
        from r1_script import active_line_id, meet_line_id
        p = resolve_persona('p1_career_switcher', variant='v1')
        for persona_flags in ({'R1_INTERVIEWER_DEX': '0'},
                              {'R1_INTERVIEWER_DEX': '1', 'R1_INTERVIEWER_LEXY': '0'},
                              {'R1_INTERVIEWER_DEX': '1', 'R1_INTERVIEWER_LEXY': '1'}):
            for copy_flag in ('0', '1'):
                with patch.dict(os.environ, {**persona_flags, 'R1_SPOKEN_LINES': copy_flag}):
                    for ident in LINES:
                        for actual_id in (ident, active_line_id(ident), meet_line_id(active_line_id(ident))):
                            legacy = line(actual_id, first_name='Alex', **p.line_values)
                            actual = line(actual_id, staged=True, first_name='Alex', **p.line_values)
                            self.assertNotIn('twenty minutes', actual, actual_id)
                            self.assertNotIn('thirty minutes', actual, actual_id)
                            if 'twenty minutes' in legacy:
                                self.assertIn('twenty-five minutes', actual, actual_id)
                            if 'thirty minutes' in legacy:
                                self.assertIn('thirty-five minutes', actual, actual_id)


class WaitingMovesOn(unittest.TestCase):
    """D4: while the director waits for a clock backstop she must not say one default line turn
    after turn. A stage whose work is done (or whose deep path is spent) moves on truthfully."""

    def director(self, **kwargs):
        from r1_stages import StageDirector
        return StageDirector(**kwargs)

    def ready_discovery(self, d):
        d.record_spoken('ST-DOMAIN', 10, turn=1)
        d.record_spoken('ST-MOTIVATION', 20, turn=2)
        d.observe_candidate('Tell me about your evenings and what you tried.', 30, turn=3,
                            explored_facts=('time', 'value'))

    def test_discovery_with_its_facts_found_moves_on_after_one_unlinked_invitation(self):
        d = self.director()
        self.ready_discovery(d)
        self.assertEqual(d.next_intent(30, turn=3).line_id, 'ST-INVITE')
        d.record_spoken('ST-INVITE', 31, turn=3)
        d.observe_candidate('Our programme has lots of great features.', 60, turn=4)
        self.assertEqual(d.next_intent(60, turn=4).line_id, 'ST-ACK')
        d.record_spoken('ST-ACK', 61, turn=4)
        d.next_intent(90, turn=5)
        exit_event = [e for e in d.events if e['kind'] == 'stage_exited'][-1]
        self.assertEqual((exit_event['stage_id'], exit_event['exit_reason']), ('discovery', 'budget'))
        self.assertEqual(d.stage_id, 'time')

    def test_a_linked_turn_still_exits_discovery_on_evidence(self):
        d = self.director()
        self.ready_discovery(d)
        d.record_spoken('ST-INVITE', 31, turn=3)
        d.observe_candidate('Given your kids, let us plan around evenings.', 60, turn=4, linked=True)
        d.record_spoken('ST-ACK', 61, turn=4)
        d.next_intent(90, turn=5)
        exit_event = [e for e in d.events if e['kind'] == 'stage_exited'][-1]
        self.assertEqual(exit_event['exit_reason'], 'semantic')

    def objection_heard(self, d):
        d.next_intent(360, turn=1)
        d.record_spoken('F2-PRIMARY', 361, turn=1)
        d.observe_candidate('It is flexible.', 380, turn=2)
        d.record_spoken('F2-PUSH', 381, turn=2)
        d.observe_candidate('Trust us, it is flexible.', 400, turn=3)

    def test_a_generic_answer_to_the_follow_up_test_is_an_unresolved_exit(self):
        d = self.director()
        self.objection_heard(d)
        d.record_spoken('ST-FOLLOWUP-time', 401, turn=3)
        d.observe_candidate('Many learners manage it fine.', 420, turn=4)
        self.assertEqual(d.next_intent(420, turn=4).line_id, 'ST-UNRESOLVED')
        d.record_spoken('ST-UNRESOLVED', 421, turn=4)
        d.next_intent(440, turn=5)
        exit_event = [e for e in d.events if e['kind'] == 'stage_exited'][-1]
        self.assertEqual((exit_event['stage_id'], exit_event['exit_reason']), ('time', 'budget'))

    def test_repeated_non_answers_move_on_only_once_the_stage_moves_are_heard(self):
        d = self.director()
        d.next_intent(360, turn=1)
        d.record_spoken('F2-PRIMARY', 361, turn=1)
        for turn in range(2, 6):  # the push is still owed: non-answers never skip it
            d.observe_candidate('Hmm.', 360 + turn, turn=turn, substantive=False)
            self.assertEqual(d.next_intent(360 + turn, turn=turn).move_id, 'F2-PUSH')
        d.record_spoken('F2-PUSH', 370, turn=5)
        for turn in range(6, 8):
            d.observe_candidate('Okay.', 370 + turn, turn=turn, substantive=False)
            self.assertIsNone(d.next_intent(370 + turn, turn=turn).move_id)
            self.assertNotEqual(d.next_intent(370 + turn, turn=turn).line_id, 'ST-UNRESOLVED')
        d.observe_candidate('Okay.', 380, turn=8, substantive=False)
        self.assertEqual(d.next_intent(380, turn=8).line_id, 'ST-UNRESOLVED')


if __name__ == '__main__':
    unittest.main()
