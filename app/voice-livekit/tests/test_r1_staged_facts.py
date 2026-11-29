"""S04 facts, audible provenance, depth, withheld details and dark compatibility."""
import copy
import os
import re
import unittest
from unittest.mock import patch

from r1_personas import PERSONAS, resolve_persona
from r1_roleplay import RolePlayEngine
from r1_staged_content import staged_facts
from r1_tracker import StagedFactTracker


class Facts(unittest.TestCase):
    def tracker(self, ident='p1_career_switcher', variant='v1'):
        return StagedFactTracker(resolve_persona(ident, variant=variant))

    def test_all_sixteen_facts_and_fortyeight_authored_hints(self):
        from r1_stages import price_talk
        for persona in PERSONAS:
            baseline = None
            for variant in persona.variants:
                p = resolve_persona(persona.id, variant=variant.id)
                facts = staged_facts(p)
                self.assertEqual(set(facts), {'time', 'value', 'funding', 'decision'})
                hints = tuple(f.hints for f in facts.values())
                if baseline is None:
                    baseline = hints
                self.assertEqual(hints, baseline)
                for fact in facts.values():
                    self.assertEqual(len(set(fact.hints)), 3)
                    for text in (*fact.hints, fact.full_text, fact.test_text, fact.surface_text):
                        self.assertLessEqual(len(text.split()), 45, text)
                        self.assertNotRegex(text.lower(), r'\b(guaranteed|guarantee|emi|mentor|joint call)\b')
                        if fact.id != 'funding':
                            self.assertFalse(price_talk(text), text)
                    self.assertTrue(fact.markers)
                    self.assertTrue(fact.fit_actions)
                funding = facts['funding']
                self.assertEqual(funding.pricing_branch, 'upfront_reassurance' if persona.id == 'p3_data_analyst' else 'emi')
                self.assertEqual('savings' in funding.full_text.lower(), persona.id == 'p3_data_analyst')

    def test_specific_question_releases_full_fact_without_h_topic_probe(self):
        t = self.tracker()
        t.observe_candidate('What time could you study around your family?', turn=1, stage_id='discovery')
        line, text = t.next_disclosure('discovery', turn=1)
        self.assertEqual(line, 'ST-FACT-time')
        self.assertEqual(text, t.facts['time'].full_text)
        self.assertIsNone(t.records['time']['first_reveal_turn'])
        t.record_spoken(line, text, turn=1)
        self.assertEqual(t.records['time']['discovery_source'], 'unprompted')
        self.assertIsNone(t.records['funding']['first_reveal_turn'])
        e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        plan = e.plan_turn('What time could you study around your family?', 10)
        e.record_spoken(plan, plan.scripted_text)
        self.assertEqual(e.tracker.gate.released_count, 0)
        self.assertEqual(e.staged_facts.records['time']['first_probe_turn'], 1)

    def test_hint_round_robin_strengths_and_no_silent_or_repair_spend(self):
        t = self.tracker()
        heard = []
        for turn in range(1, 19):
            t.observe_candidate('The learning programme has many interesting features.', turn=turn, stage_id='discovery')
            proposal = t.next_disclosure('discovery', turn=turn)
            if proposal:
                heard.append(proposal[0])
                t.record_spoken(*proposal, turn=turn)
        self.assertEqual(heard, [f'ST-HINT-{fact}-{strength}' for strength in range(1, 4)
                                for fact in ('time', 'value', 'decision')])
        self.assertIsNone(t.records['time']['first_probe_turn'])
        self.assertEqual(t.records['time']['max_hint_strength'], 3)
        self.assertEqual(t.records['time']['discovery_source'], 'volunteered')
        self.assertIsNone(t.records['funding']['first_cue_turn'])
        before = copy.deepcopy(t.records)
        for turn in range(19, 25):
            t.observe_candidate('Sorry?', turn=turn, stage_id='discovery', substantive=False)
            self.assertIsNone(t.next_disclosure('discovery', turn=turn))
        self.assertEqual(before, t.records)

    def test_cue_probe_reveal_are_distinct_and_vague_question_is_scoped(self):
        t = self.tracker()
        t.cue('time', 'surface', 1, t.facts['time'].surface_text)
        t.observe_candidate('Tell me more?', turn=2, stage_id='time')
        proposal = t.next_disclosure('time', turn=2)
        t.record_spoken(*proposal, turn=2)
        r = t.records['time']
        self.assertEqual((r['first_cue_turn'], r['first_probe_turn'], r['first_reveal_turn']), (1, 2, 2))
        self.assertEqual(r['discovery_source'], 'after_hint')
        t.observe_candidate('What time could you study?', turn=3, stage_id='time')
        self.assertEqual(r['discovery_source'], 'after_hint')
        u = self.tracker()
        u.record_spoken('ST-FACT-time', u.facts['time'].full_text, turn=1)
        u.observe_candidate('When can you study?', turn=2, stage_id='discovery')
        self.assertEqual(u.records['time']['discovery_source'], 'after_reveal')
        u.observe_candidate('What is your monthly budget?', turn=3, stage_id='discovery')
        self.assertIsNone(u.records['funding']['first_probe_turn'])

    def test_partial_audio_and_speculation_do_not_spend_hints_or_release_facts(self):
        t = self.tracker()
        for turn in (1, 2):
            t.observe_candidate('I can explain how the programme works.', turn=turn, stage_id='discovery')
        proposal = t.next_disclosure('discovery', turn=2)
        t.record_spoken(proposal[0], proposal[1][:8], turn=2)
        self.assertEqual(t.next_disclosure('discovery', turn=2), proposal)
        t.record_spoken(*proposal, turn=2)
        self.assertEqual(t.records['time']['max_hint_strength'], 1)
        e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        speculative = e.speculative_copy()
        plan = speculative.plan_turn('What time could you study?', 10)
        speculative.record_spoken(plan, plan.scripted_text)
        self.assertIsNone(e.staged_facts.records['time']['first_reveal_turn'])
        plan = e.plan_turn('What time could you study?', 10)
        e.reply_lost(plan)
        self.assertIsNone(e.staged_facts.records['time']['first_reveal_turn'])

    def test_tailoring_needs_audible_constraint_action_and_no_negated_or_echo_fit(self):
        t = self.tracker()
        strong = "Evenings only? Let's build the plan around those and a weekend catch-up."
        self.assertNotEqual(t.classify_answer(strong, 'time'), 'tailored')
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        self.assertEqual(t.classify_answer(strong, 'time'), 'tailored')
        for text in ("It's flexible, trust me.", t.facts['time'].full_text,
                     'You have two kids and evenings and weekends only.',
                     "We cannot build a catch-up plan around your evenings.",
                     'If you had kids we could make a weekend plan.'):
            self.assertNotEqual(t.classify_answer(text, 'time'), 'tailored', text)
        t.observe_candidate("It's flexible.", turn=2, stage_id='time')
        t.observe_candidate(strong, turn=3, stage_id='time')
        self.assertEqual([a['fit'] for a in t.answers], ['generic', 'tailored'])
        self.assertTrue(all(a['source'] == 'rule' for a in t.answers))

    def test_surface_alone_cannot_make_an_unheard_constraint_part_of_fit(self):
        t = self.tracker()
        t.cue('time', 'surface', 1, t.facts['time'].surface_text)
        self.assertNotEqual(t.classify_answer("Let's build a weekend catch-up plan.", 'time'), 'tailored')
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=2)
        for echo in ('Your evening schedule.', 'Your kids need a plan.', 'A weekend catch-up.'):
            self.assertNotEqual(t.classify_answer(echo, 'time'), 'tailored')

    def test_every_persona_supports_short_tailored_repairs(self):
        replies = {
            'p1_career_switcher': ("Let's plan evening slots and a weekend catch-up.", "We can use a Python project routine with a help review when stuck."),
            'p2_recent_grad': ("We can split evenings between reporting, interviews and study.", "Let's practice applied ML cases to connect those videos."),
            'p3_data_analyst': ("We can reserve a catch-up slot after quarter-end reporting.", "Let's review an advanced ML project beyond SQL basics."),
            'p4_research_scholar': ("We can plan catch-up slots around research and supervision.", "Let's practice an industry case using your statistics background."),
        }
        for ident, (time, value) in replies.items():
            t = self.tracker(ident)
            for fact, reply in (('time', time), ('value', value)):
                t.record_spoken('ST-FACT-' + fact, t.facts[fact].full_text, turn=1)
                self.assertEqual(t.classify_answer(reply, fact), 'tailored', (ident, reply))

    def test_multiple_questions_queue_full_answers_and_statements_never_invent_probes(self):
        t = self.tracker()
        t.observe_candidate('What time can you study and what learning have you tried?', turn=1, stage_id='discovery')
        p = t.next_disclosure('discovery', turn=1)
        t.record_spoken(*p, turn=1)
        # S12c: the second fact is told on her next turn only when his turn still invites it.
        t.observe_candidate('Could you tell me more?', turn=2, stage_id='discovery')
        self.assertEqual(t.next_disclosure('discovery', turn=2)[0], 'ST-FACT-value')
        t = self.tracker()
        t.observe_candidate('What time can you study and what learning have you tried?', turn=1, stage_id='discovery')
        p = t.next_disclosure('discovery', turn=1)
        t.record_spoken(*p, turn=1)
        t.observe_candidate('That helps me understand.', turn=2, stage_id='discovery')
        self.assertNotEqual(t.next_disclosure('discovery', turn=2)[0], 'ST-FACT-value')
        t.observe_candidate('What learning have you tried before?', turn=3, stage_id='discovery')
        self.assertEqual(t.next_disclosure('discovery', turn=3)[0], 'ST-FACT-value')
        u = self.tracker()
        u.observe_candidate('Let me explain how learning works and how study time is managed.', turn=1, stage_id='discovery')
        self.assertTrue(all(r['first_probe_turn'] is None for r in u.records.values()))

    def test_pricing_branch_uses_actual_disclosure_and_p3_never_gets_monthly_card(self):
        e = RolePlayEngine(resolve_persona('p3_data_analyst', variant='v1'), staged=True)
        p = e.plan_turn('What is your budget?', 10)
        self.assertNotIn('hundred', p.scripted_text)
        self.assertIsNone(e.staged_facts.records['funding']['first_probe_turn'])
        p = e.plan_turn('What is your budget?', 840)
        self.assertEqual(e.staged_facts.pricing_branch, 'clarify')
        self.assertIn('savings', p.scripted_text)
        self.assertNotIn('hundred', p.scripted_text)
        e.record_spoken(p, p.scripted_text)
        p = e.plan_turn('We can discuss the eligible upfront option.', 850)
        self.assertEqual(e.staged_facts.pricing_branch, 'upfront_reassurance')

    def test_cuts_at_every_word_do_not_grant_unheard_hint_strength(self):
        t = self.tracker()
        for fact in t.facts.values():
            for strength, hint in enumerate(fact.hints, 1):
                for cut in range(1, len(hint.split())):
                    u = self.tracker()
                    spoken = ' '.join(hint.split()[:cut])
                    u.record_spoken(f'ST-HINT-{fact.id}-{strength}', spoken, turn=1)
                    identity = hint.split('. ', 1)[0].rstrip('.')
                    self.assertEqual(u.records[fact.id]['max_hint_strength'],
                                     strength if identity in spoken else 0)

    def test_partial_hint_counts_after_identity_without_crediting_unheard_tail(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        for r in (360, 370, 380):
            p = e.plan_turn('The course has many features.', r)
            e.record_spoken(p, p.scripted_text)
        p = e.plan_turn('The programme is flexible.', 390)
        self.assertEqual(p.line_id, 'ST-HINT-time-3')
        prefix = p.scripted_text.split('. ', 1)[0] + '.'
        e.record_spoken(p, prefix, interrupted=True)
        self.assertEqual(e.staged_facts.records['time']['max_hint_strength'], 3)
        self.assertEqual(e.staged_facts.audible['time'][-1], prefix)
        self.assertNotIn('fixed daily routine', ' '.join(e.staged_facts.audible['time']))

    def test_guard_authorizes_only_the_assigned_fact_and_strength(self):
        from r1_guard import guard_text
        e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        plan = e.plan_turn('What time could you study around your family?', 10)
        self.assertEqual(guard_text(plan.scripted_text, plan.guard_ctx).text, plan.scripted_text)
        for leaked in (e.staged_facts.facts['value'].full_text,
                       e.staged_facts.facts['funding'].full_text):
            result = guard_text(leaked, plan.guard_ctx)
            self.assertTrue(result.hits)
            self.assertNotEqual(result.text, leaked)
        # Knowing childcare must not release the whole legacy H3 funding topic.
        e.record_spoken(plan, plan.scripted_text)
        self.assertIsNone(e.staged_facts.records['funding']['first_reveal_turn'])

    def test_personal_tests_and_bounded_unresolved_depth(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        lines = []
        for i in range(9):
            plan = e.plan_turn('This programme has many great features for everyone.', 360 + i * 10)
            lines.append(plan.scripted_text)
            e.record_spoken(plan, plan.scripted_text)
        self.assertIn(e.staged_facts.facts['time'].test_text, lines)
        self.assertTrue(any(x['exit_reason'] == 'budget' for x in e.director.events if x['kind'] == 'stage_exited'))
        self.assertEqual(e.director.stage_id, 'value')
        self.assertFalse(any(x['kind'] == 'objection_resolved' for x in e.staged_facts.events))

    def test_cancelled_audio_never_spends_multiple_depth_opportunities(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        p = e.plan_turn('Please explain your concern.', 360)
        e.record_spoken(p, p.scripted_text)
        for r in range(370, 440, 10):
            p = e.plan_turn('The course has many interesting features.', r)
            e.reply_lost(p)
        self.assertEqual(e.director.opportunities, 1)
        self.assertEqual(e.director.stage_id, 'time')
        self.assertEqual(e.staged_facts.records['time']['max_hint_strength'], 0)

    def test_diagnostic_overflow_never_disables_a_later_tailored_repair(self):
        t = self.tracker()
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        for turn in range(1, 190):
            t.observe_candidate('The course has interesting features.', turn=turn, stage_id='time')
        t.observe_candidate("Let's build a weekend catch-up plan around your evenings.", turn=190, stage_id='time')
        self.assertTrue(t.tailored_at(190, 'time'))
        self.assertLessEqual(len(t.answers), 160)

    def test_generic_answer_repair_resolves_only_after_audible_acknowledgement(self):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        for r, text in ((10, 'When can you study?'), (360, 'Please explain your concern.'),
                        (370, 'We have a flexible programme.'), (380, 'Trust me, the features are great.')):
            p = e.plan_turn(text, r)
            e.record_spoken(p, p.scripted_text)
        p = e.plan_turn("Let's build a weekend catch-up plan around your evenings.", 390)
        self.assertEqual(p.line_id, 'ST-ACK')
        self.assertFalse(any(v['kind'] == 'objection_resolved' for v in e.staged_facts.events))
        e.record_spoken(p, 'That helps', interrupted=True)
        self.assertFalse(any(v['kind'] == 'objection_resolved' for v in e.staged_facts.events))
        e.record_spoken(p, p.scripted_text)
        resolved = [v for v in e.staged_facts.events if v['kind'] == 'objection_resolved']
        self.assertEqual(resolved[0]['answer_turn'], p.turn)


class ReviewFixes(unittest.TestCase):
    """S04 review: told facts, scoped why-questions, spoken background, contractions."""

    def engine(self, ident='p1_career_switcher', variant='v1'):
        with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
            return RolePlayEngine(resolve_persona(ident, variant=variant), staged=True)

    def test_a_told_fact_is_never_repeated_and_the_stage_moves_on(self):
        e = self.engine()
        full = e.staged_facts.facts['time'].full_text
        spoken = []
        for r, text in ((10, 'When can you study?'), (20, 'How many hours could you study each week?'),
                        (360, 'Okay, what is on your mind?'), (370, 'How much time can you give each week?'),
                        (380, 'What schedule would suit you?')):
            p = e.plan_turn(text, r)
            spoken.append(p.scripted_text)
            e.record_spoken(p, p.scripted_text)
        self.assertEqual(spoken.count(full), 1, spoken)
        # Already told: the next relevant question goes straight to her personal test.
        self.assertIn(e.staged_facts.facts['time'].test_text, spoken)
        t = StagedFactTracker(resolve_persona('p1_career_switcher', variant='v1'))
        t.observe_candidate('When can you study?', turn=1, stage_id='discovery')
        t.record_spoken(*t.next_disclosure('discovery', turn=1), turn=1)
        t.observe_candidate('Do your kids affect your study time?', turn=2, stage_id='discovery')
        proposal = t.next_disclosure('discovery', turn=2)
        self.assertFalse(proposal and '-time' in proposal[0], proposal)
        self.assertEqual(t.records['time']['first_probe_turn'], 1)

    def test_bare_why_follows_the_cued_worry_not_the_decision_fact(self):
        e = self.engine()
        p = e.plan_turn('Please share your concern.', 360)
        self.assertEqual(p.move_id, 'F2-PRIMARY')
        e.record_spoken(p, p.scripted_text)
        p = e.plan_turn('Why do you feel that way?', 370)
        self.assertEqual(p.line_id, 'ST-FACT-time')
        self.assertIsNone(e.staged_facts.records['decision']['first_probe_turn'])
        # A motivation question is still the decision/motivation fact.
        t = StagedFactTracker(resolve_persona('p1_career_switcher', variant='v1'))
        t.observe_candidate('Why do you want to move into data science now?', turn=1, stage_id='discovery')
        self.assertEqual(t.next_disclosure('discovery', turn=1)[0], 'ST-FACT-decision')

    def test_spoken_background_is_plain_once_and_never_a_hidden_fact(self):
        from r1_guard import guard_text
        hidden = {'p1_career_switcher': 'consolidat', 'p2_recent_grad': 'final',
                  'p3_data_analyst': 'passed over', 'p4_research_scholar': 'rejected'}
        for persona in PERSONAS:
            for variant in persona.variants:
                e = self.engine(persona.id, variant.id)
                p = e.plan_turn('Tell me about your work background.', 10)
                self.assertEqual(p.line_id, 'ST-DOMAIN')
                self.assertNotIn(';', p.scripted_text)
                self.assertNotIn(e.persona.profile, p.scripted_text)
                self.assertNotIn(hidden[persona.id], p.scripted_text.lower())
                self.assertIn(variant.employer, p.scripted_text)
                self.assertEqual(guard_text(p.scripted_text, p.guard_ctx).text, p.scripted_text)

    def test_guard_never_duplicates_the_authored_line_it_blocks(self):
        from dataclasses import replace as dc_replace
        from r1_guard import guard_text
        e = self.engine()
        p = e.plan_turn('Tell me about your work background.', 10)
        line = 'I quit my job. Call me on 9876543210 anytime.'
        ctx = dc_replace(p.guard_ctx, stage_safe_text=line, staged_authorized_text=line)
        out = guard_text(line, ctx).text
        self.assertEqual(out.count('I quit my job.'), 1, out)
        self.assertNotIn('9876543210', out)

    def test_d1_very_short_specific_answers_count_without_an_offer_phrase(self):
        """D1 (design section 6 rule 3): "Very short specific responses count." A clipped plan
        that names her constraint, an action and its own specifics is tailored with no "let's"
        or "we'll"; restating her words, a bare noun phrase, negation and hypotheticals are not."""
        def tracker(ident='p1_career_switcher'):
            return StagedFactTracker(resolve_persona(ident, variant='v1'))
        t = tracker()
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        t.cue('time', 'test', 2, t.facts['time'].test_text)
        for text in ('Two weeknight hours once the kids sleep, recordings on Sunday for missed ones.',
                     'Kids first: Tuesday and Thursday nights, Sunday catch-up block.',
                     'Evenings after bedtime, plus a Saturday recovery hour.'):
            self.assertEqual(t.classify_answer(text, 'time'), 'tailored', text)
        for text in ('Your kids need a plan.', 'A weekend catch-up.', 'Your evening schedule.',
                     'Kids, evenings, weekends, a plan to catch up.',
                     "If I were you I'd use recordings on Sundays around the kids.",
                     'Imagine Sunday recordings for missed nights with the kids.',
                     'No recordings on Sundays around the kids, sorry.',
                     "Recordings won't work around the kids on Sundays.",
                     'Evenings are hard with kids; many learners schedule extra time.',
                     'Most students with kids just use the weekend recordings.'):
            self.assertNotEqual(t.classify_answer(text, 'time'), 'tailored', text)
        # The same reading holds for every persona's own constraint and action words.
        short = {
            'p2_recent_grad': ('value', 'Mock ML case rounds every Friday, mentor feedback after each one.'),
            'p3_data_analyst': ('time', 'After each quarter-end crunch, two recovery evenings that week.'),
            'p4_research_scholar': ('value', 'Weekly industry case drills, reviewed against interview rubrics.'),
        }
        for ident, (fact, text) in short.items():
            u = tracker(ident)
            u.record_spoken('ST-FACT-' + fact, u.facts[fact].full_text, turn=1)
            self.assertEqual(u.classify_answer(text, fact), 'tailored', (ident, text))

    def test_contracted_offers_count_as_tailored_actions(self):
        t = StagedFactTracker(resolve_persona('p1_career_switcher', variant='v1'))
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        for text in ("We'll build a catch-up plan around your evenings.",
                     "I'll set up a weekend catch-up plan around the kids.",
                     "You\u2019ll get a catch-up plan for the evenings you miss."):
            self.assertEqual(t.classify_answer(text, 'time'), 'tailored', text)
        for text in ("We'll see, the course is flexible for everyone.",
                     "We won't build a catch-up plan around your evenings."):
            self.assertNotEqual(t.classify_answer(text, 'time'), 'tailored', text)


GENERIC_PITCH = 'Our programme has lots of great features.'


def cut_strongest_hint(persona, fact):
    """A staged call (every line voiced by its authored text) until her strongest ``fact`` hint,
    cut by the candidate right after its identifying sentence. Returns the engine, the heard
    text and the next plan."""
    from tests.test_r1_staged_voice import engine, hear
    e = engine(persona)
    r = 10
    for _ in range(120):
        plan = e.plan_turn(GENERIC_PITCH, r)
        if plan.line_id == f'ST-HINT-{fact}-3':
            spec = e.staged_facts.facts[fact]
            heard = 'Right. ' + spec.hint_identifiers[2] + '.'
            e.compose_speech(plan, 'Right.')
            e.record_spoken(plan, heard, r_sec=e.last_r + 2, interrupted=True, by_candidate=True)
            return e, heard, e.plan_turn('Hmm, okay.', r + 20)
        hear(e, plan, r=r)
        r += 30
    raise AssertionError(f'no strongest {fact} hint')


class AstraCutHint(unittest.TestCase):
    """Finding 5: after a strongest hint cut after its identifying sentence, the next reminder,
    the guard exemption and the branches keyed on the fact rely only on what was heard; the hint
    strength recorded for HR stays 3 as designed."""

    def test_the_reminder_quotes_only_what_was_heard(self):
        e, heard, nxt = cut_strongest_hint('p2_recent_grad', 'time')
        rec = e.staged_facts.records['time']
        self.assertEqual(rec['max_hint_strength'], 3)  # HR's record, as designed
        self.assertIsNotNone(rec['first_reveal_turn'])
        self.assertIsNotNone(nxt.reminder)
        identifying = e.staged_facts.facts['time'].hint_identifiers[2]
        self.assertIn(identifying, nxt.reminder)
        self.assertNotIn('I need to see how study would fit into the same week.', nxt.reminder)
        self.assertNotIn(e.staged_facts.facts['time'].full_text, nxt.reminder)

    def test_the_guard_exempts_only_the_heard_part(self):
        from r1_guard import guard_text
        e, heard, nxt = cut_strongest_hint('p2_recent_grad', 'time')
        self.assertNotIn('time', nxt.guard_ctx.staged_known_facts)
        unheard = 'I need to see how study would fit into the same week.'
        self.assertEqual(guard_text(unheard, nxt.guard_ctx).text, '')
        # Her heard words, said again in other words, stay hers to say.
        again = 'My contract reporting work and interview preparation both take up my evenings.'
        self.assertEqual(guard_text(again, nxt.guard_ctx).text, again)

    def test_a_later_full_answer_makes_the_whole_fact_hers(self):
        from tests.test_r1_staged_voice import hear
        e, heard, nxt = cut_strongest_hint('p2_recent_grad', 'time')
        hear(e, nxt)
        r = e.last_r + 30
        full = e.staged_facts.facts['time'].full_text
        for _ in range(6):
            plan = e.plan_turn('How do your evenings and the rest of your week work right now?', r)
            hear(e, plan, r=r)
            r += 30
            if 'time' in e.staged_facts._told:
                break
        self.assertIn('time', e.staged_facts._told)
        later = e.plan_turn(GENERIC_PITCH, r)
        self.assertIsNotNone(later.reminder)
        self.assertIn(full, later.reminder)
        self.assertIn('time', later.guard_ctx.staged_known_facts)

    def test_a_fact_told_in_her_own_words_is_reminded_as_she_said_it(self):
        from tests.test_r1_staged_voice import WORK, engine, hear
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-time')
        own = ('Well, with my two kids I only get evenings and weekends to study. I need a plan '
               'that still works when something comes up at home.')
        hear(e, plan, own, 40)
        later = e.plan_turn(GENERIC_PITCH, 70)
        self.assertIsNotNone(later.reminder)
        self.assertIn('with my two kids I only get evenings and weekends to study', later.reminder)
        self.assertNotIn(e.staged_facts.facts['time'].full_text, later.reminder)

    def test_the_pricing_branch_keys_on_the_heard_part(self):
        for persona, branch in (('p2_recent_grad', 'emi'),
                                ('p3_data_analyst', 'upfront_reassurance')):
            with self.subTest(persona=persona):
                e, heard, nxt = cut_strongest_hint(persona, 'funding')
                self.assertEqual(e.staged_facts.records['funding']['max_hint_strength'], 3)
                self.assertEqual(e.staged_facts.select_pricing_branch(nxt.turn), branch)


if __name__ == '__main__':
    unittest.main()
