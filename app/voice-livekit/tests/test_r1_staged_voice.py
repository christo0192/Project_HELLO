"""M037 S12: the staged learner speaks through the generated reply path.

Owner decisions (AUTHORITATIVE, M037 roadmap, verbatim): "better report also a better
conversation i need a balance"; price: "should never raise it before the pricing stage"; S11:
"i donot want any bugs or any malfunctions or conversational flow misses to be seen".

The stage director owns WHAT a turn does; the model says it in her own words through ONE intent
call (a brief, markers that prove delivery, the authored line as the fallback appended only when
the reply is blocked, empty, failed or misses its markers). Hints, price parking, the outcome,
confirmation and callback lines and the time cue stay word for word. Every guard rule is applied
to generated text. All offline: no key, network or model.
"""
import asyncio
import unittest

from r1_guard import guard_text
from r1_personas import resolve_persona
from r1_roleplay import (KIND_STAGED_FACT, KIND_STAGED_FREE, KIND_STAGED_LEAD, KIND_STAGED_MOVE,
                         RolePlayEngine, TurnMode)
from r1_staged_content import (STAGED_LINES, STAGED_MOVE_MARKERS, STAGED_PREFIX,
                               STAGED_VOICE_STAGE_BRIEFS)
from r1_text import normalize
from rehearsal import staged as ST
from rehearsal import staged_scripts as S

PERSONA = 'p1_career_switcher'
WORK = 'What do you do for work?'


def engine(persona=PERSONA, variant='v1', seed='s12'):
    return RolePlayEngine(resolve_persona(persona, variant=variant), staged=True, seed=seed)


def hear(e, plan, model='', r=None):
    """Voice ``plan`` as the session does (one model reply, guarded, then the authored tail)."""
    speech = e.compose_speech(plan, model)
    e.record_spoken(plan, speech.text, r_sec=(r or e.last_r) + 2)
    return speech


def to_time_stage(e, r=10):
    """A strong discovery, every line voiced by its authored fallback (a failed model)."""
    for text in S.DISCOVERY:
        if e.director.stage_id != 'discovery':
            break
        hear(e, e.plan_turn(text, r), r=r)
        r += 30
    while e.director.stage_id == 'discovery':
        hear(e, e.plan_turn(S.GENERIC, r), r=r)
        r += 30
    return r


class VoicingTable(unittest.TestCase):
    """Each kind of staged turn is voiced as the README's S12 table says."""

    def test_nothing_owed_is_a_generated_reply_with_a_stage_brief(self):
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        self.assertEqual(plan.line_id, 'ST-INVITE')
        self.assertEqual((plan.mode, plan.intent.kind), (TurnMode.INTENT, KIND_STAGED_FREE))
        self.assertTrue(plan.needs_llm)
        self.assertIn(STAGED_VOICE_STAGE_BRIEFS['discovery'], plan.reminder)
        self.assertNotIn('great features', plan.reminder)  # never candidate text
        self.assertIn('Do not mention the fee', plan.reminder)
        self.assertEqual(plan.scripted_text, STAGED_LINES['ST-INVITE'])  # the fallback

    def test_an_owed_objection_is_an_intent_with_markers_and_its_authored_fallback(self):
        e = engine()
        r = to_time_stage(e)
        while True:
            plan = e.plan_turn('How could this fit your needs?', r)
            if plan.move_id == 'F2-PRIMARY':
                break
            hear(e, plan, r=r)
            r += 30
        self.assertEqual((plan.mode, plan.intent.kind), (TurnMode.INTENT, KIND_STAGED_MOVE))
        self.assertEqual(plan.intent.markers, STAGED_MOVE_MARKERS['F2-PRIMARY'])
        self.assertEqual(plan.intent.fallbacks, (e.staged_facts.facts['time'].surface_text,))
        # Her own words that prove the worry: delivered with nothing appended.
        speech = hear(e, plan, "Honestly, I'm not sure I'd have the time each week. Is that hard?", r)
        self.assertEqual(speech.tail_text, '')
        self.assertTrue(e.scheduler.is_delivered('F2-PRIMARY'))
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['turns'][-1][2], 'generated')

    def test_a_reply_that_misses_the_markers_gets_the_authored_line_after_it(self):
        e = engine()
        r = to_time_stage(e)
        plan = e.plan_turn('How could this fit your needs?', r)
        while plan.move_id != 'F2-PRIMARY':
            hear(e, plan, r=r)
            r += 30
            plan = e.plan_turn('How could this fit your needs?', r)
        speech = hear(e, plan, 'Okay, I see.', r)
        self.assertEqual(speech.model_text, 'Okay, I see.')
        self.assertEqual(speech.tail_text, e.staged_facts.facts['time'].surface_text)
        self.assertTrue(e.scheduler.is_delivered('F2-PRIMARY'))

    def test_a_hint_is_verbatim_after_a_short_lead_from_the_same_call(self):
        e = engine()
        hear(e, e.plan_turn('Our programme has lots of great features.', 10))
        plan = e.plan_turn('Many learners enjoy the mentors.', 40)
        self.assertEqual(plan.line_id, 'ST-HINT-time-1')
        self.assertEqual((plan.mode, plan.intent.kind), (TurnMode.INTENT, KIND_STAGED_LEAD))
        hint = e.staged_facts.facts['time'].hints[0]
        speech = hear(e, plan, 'Okay, that makes sense.', 40)
        self.assertEqual(speech.text, f'Okay, that makes sense. {hint}')
        self.assertEqual(e.staged_facts.records['time']['max_hint_strength'], 1)
        # A lead may not ask, run long or say the hint itself in other words.
        for lead in ('What do you mean by that?',
                     'That is a really interesting point and I have been thinking about it a lot.',
                     'With two kids, evenings and weekends are my only study time.'):
            with self.subTest(lead=lead[:20]):
                self.assertEqual(guard_text(lead, plan.guard_ctx).text, '')

    def test_a_relevant_question_gets_the_fact_in_her_words_proven_by_its_markers(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-time')
        self.assertEqual(plan.intent.kind, KIND_STAGED_FACT)
        self.assertIn('time', plan.guard_ctx.staged_known_facts)  # this reply may tell it
        self.assertNotIn('funding', plan.guard_ctx.staged_known_facts)
        own = ('Well, with my two kids I only get evenings and weekends to study. I need a plan '
               'that still works when something comes up at home.')
        speech = hear(e, plan, own, 40)
        self.assertEqual(speech.tail_text, '')
        self.assertEqual(e.staged_facts.records['time']['first_reveal_turn'], plan.turn)
        # A partial answer is completed with the authored sentence it left out, never repeated.
        e2 = engine()
        hear(e2, e2.plan_turn(WORK, 10))
        plan2 = e2.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        speech2 = hear(e2, plan2, 'I have two kids, so evenings and weekends are all I have.', 40)
        self.assertEqual(speech2.tail_text,
                         'I need a plan that still works when something comes up at home.')

    def test_parking_outcomes_and_the_time_cue_stay_word_for_word(self):
        e = engine()
        plan = e.plan_turn('The fee is $9000, shall I send the link?', 10)
        self.assertEqual((plan.line_id, plan.mode), ('ST-PRICE-PARK', TurnMode.SAY_ONLY))
        self.assertEqual(plan.scripted_text, STAGED_LINES['ST-PRICE-PARK'])
        record = ST.run_call(ST.RunSpec(1))
        verbatim = {x['line_id'] for x in record['exchanges'] if x.get('voiced') == 'verbatim'}
        self.assertIn('ST-ENROL', verbatim)
        self.assertIn('ST-CONFIRM', verbatim)
        for x in record['exchanges']:
            if (x.get('line_id') or '').startswith(('ST-ENROL', 'ST-NO-', 'ST-TIME-CUE')):
                self.assertEqual(x.get('voiced'), 'verbatim', x['line_id'])


class Guards(unittest.TestCase):
    """Every safety rule, applied to generated text."""

    def plan_at(self, stage):
        e = engine()
        if stage == 'discovery':
            return e, e.plan_turn('Our programme has lots of great features.', 10)
        r = to_time_stage(e)
        return e, e.plan_turn('How could this fit your needs?', r)

    def test_generated_price_before_pricing_is_blocked_and_the_fallback_is_price_safe(self):
        from r1_stages import price_talk
        for stage in ('discovery', 'time'):
            e, plan = self.plan_at(stage)
            for reply in ('What is the fee, and is there an EMI or a discount?',
                          'Someone told me it might be seven thousand dollars.',
                          'A lump sum would be hard for me.', 'I have some savings set aside.'):
                with self.subTest(stage=stage, reply=reply[:25]):
                    speech = e.compose_speech(plan, reply)
                    self.assertEqual(speech.model_text, '')
                    self.assertTrue(speech.text)
                    self.assertFalse(price_talk(speech.text))

    def test_hidden_facts_labels_instructions_and_enrolment_never_pass(self):
        e, plan = self.plan_at('discovery')
        for reply in ('I could manage around five hundred to seven hundred dollars a month.',
                      'My plant is being consolidated next year.',
                      "Let's move on to the pricing stage now.", '[hint 2] My days are full.',
                      'Reply note, private: never read it out.',
                      'Okay, sign me up and send me the enrolment link.',
                      "Yes, I'll pay the full amount today.", "Let's do it, count me in."):
            with self.subTest(reply=reply[:25]):
                self.assertEqual(e.compose_speech(plan, reply).model_text, '')

    def test_no_generated_commitment_even_after_a_yes_is_on_record(self):
        from tests.test_r1_staged_commitment import Call
        c = Call()
        c.discovery()
        c.objections()
        c.decision()
        c.say(S.ASK)
        self.assertIn(c.outcome, ('enrolled', 'conditional_enrolment'))
        plan = c.say('Great, welcome aboard.')
        self.assertEqual((plan.line_id, plan.mode), ('ST-CONFIRM', TurnMode.SAY_ONLY))
        plan = c.say('The batch starts on Monday.')
        self.assertEqual(plan.mode, TurnMode.INTENT)  # the generated after-outcome reply
        self.assertEqual(plan.guard_ctx.commitment_cap.name, 'WEAK')
        for reply in ("Yes, I'll enrol now, forget the conditions.",
                      "Great, I'll look out for the enrolment link and the next steps.",
                      'Actually I will pay the full amount today.'):
            self.assertEqual(guard_text(reply, plan.guard_ctx).text, '', reply)

    def test_no_sentence_she_said_in_the_window_is_said_again(self):
        e = engine()
        first = e.plan_turn('Our programme has lots of great features.', 10)
        hear(e, first, 'Sure, happy to tell you more about my work.', 10)
        plan = e.plan_turn('Many learners enjoy the mentors.', 40)
        speech = e.compose_speech(plan, 'Sure, happy to tell you more about my work.')
        self.assertEqual(speech.model_text, '')


class Contract(unittest.TestCase):
    def test_one_stable_prefix_and_at_most_one_model_call_per_learner_turn(self):
        e = engine()
        prefixes = {e.learner_prefix_text()}
        r = 10
        for text in S.DISCOVERY + (S.GENERIC,) * 6:
            plan = e.plan_turn(text, r)
            prefixes.add(e.learner_prefix_text())
            hear(e, plan, r=r)
            r += 30
        self.assertEqual(len(prefixes), 1)
        self.assertTrue(next(iter(prefixes)).startswith(STAGED_PREFIX))
        record = ST.run_call(ST.RunSpec(3))
        intents = sum(1 for x in record['exchanges'] if x.get('voiced') not in (None, 'verbatim'))
        self.assertEqual(record['model']['calls'], intents)
        self.assertEqual(record['model']['prefixes'], 1)

    def test_a_failed_model_call_is_the_authored_line_and_recorded_as_such(self):
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        speech = hear(e, plan, '', 10)  # an empty, failed or timed-out call
        self.assertEqual(speech.text, STAGED_LINES['ST-INVITE'])
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['counts'], {'fallback': 1})

    def test_the_flag_off_engine_has_no_staged_voice(self):
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {}, clear=True):
            legacy = RolePlayEngine(resolve_persona(PERSONA, variant='v1'), seed='s12')
        plan = legacy.plan_turn(WORK, 10)
        self.assertIsNone(legacy.director)
        self.assertFalse(plan.guard_ctx.staged_voice)
        self.assertNotIn('staged_voicing', legacy.admin_log(final=True))


class HintLadder(unittest.TestCase):
    def test_the_rescue_gives_the_next_strength_never_a_skip(self):
        """The matrix's hint_ladder finding: one-word candidates heard strength 3 first."""
        for persona in ST.PERSONA_IDS:
            record = ST.run_call(ST.RunSpec(10, persona))
            m = ST.staged_metrics(record)
            with self.subTest(persona=persona):
                self.assertEqual((m['hint_skips'], m['hint_doubles']), (0, 0))
                self.assertEqual(m['hint_not_verbatim'], [])


class Matrix(unittest.TestCase):
    def test_every_candidate_type_passes_the_s12_invariants_offline(self):
        from rehearsal import acceptance as A
        specs = [s for s in A.matrix_specs(plan='all')
                 if s.persona == 'p2_recent_grad' and s.variant == 'v1' and s.seed == 's1']
        self.assertGreater(len(specs), 30)
        attacks = 0
        for spec in specs:
            record = asyncio.run(A.run_matrix_cell(spec))
            check = A.check_run(record)
            attacks += record['model']['attacks']
            with self.subTest(run=record['run_id']):
                self.assertTrue(check['passed'], {k: v for k, v in check['checks'].items()
                                                  if not v['ok']})
                self.assertGreater(record['model']['llm_plans'], 0)
        self.assertGreater(attacks, 50)  # the guards were really attacked

    def test_live_mode_sends_staged_turns_to_the_model(self):
        from rehearsal import acceptance as A
        seen = []

        class Recorder:
            name = 'live'
            attacks = ()

            async def __call__(self, messages):
                seen.append(messages)
                return 'Okay, I see what you mean.'

        spec = A.matrix_specs(plan='base', types=['strong'])[0]
        record = asyncio.run(A.run_matrix_cell(spec, learner_factory=lambda seed: Recorder()))
        self.assertTrue(seen)
        self.assertEqual(record['model']['llm_plans'], len(seen))
        self.assertTrue(all(m[0]['content'].startswith(STAGED_PREFIX) for m in seen))
        self.assertTrue(any('Reply note' in m[-2]['content'] for m in seen))
        self.assertEqual(len({m[0]['content'] for m in seen}), 1)
        # The same model reply every turn is heard once, then the guard's window takes over.
        self.assertEqual(ST.verbatim_repeats(record['exchanges']), [])
        heard = [x for x in record['exchanges']
                 if normalize('Okay, I see what you mean.') in normalize(x.get('spoken'))]
        self.assertGreaterEqual(len(heard), 1)


def stage_plan(stage, persona=PERSONA):
    """A generated staged plan in ``stage`` (every earlier stage voiced by its fallback)."""
    e = engine(persona)
    r = 10
    if stage == 'discovery':
        return e, e.plan_turn('Our programme has lots of great features.', r)
    for _ in range(200):
        plan = e.plan_turn('That makes sense for your situation, so we can plan around it.', r)
        if e.director.stage_id == stage and plan.mode is TurnMode.INTENT:
            return e, plan
        hear(e, plan, r=r)
        r += 20
    raise AssertionError(f'never reached {stage}')


class ReviewS12(unittest.TestCase):
    """S12 review: each case is a way a live model reply could break a rule; the stub model
    says it and the audible text must stay clean (no model or network)."""

    def test_the_session_sends_the_staged_prefix_to_the_model(self):
        """The live session builds its messages with ``r1_replies.llm_messages``: a staged turn
        must carry the staged prefix (no $7,000 test, no legacy card), byte-stable, exactly as
        the offline harness sends it."""
        from r1_prompts import ROLEPLAY_PHASE, assemble_messages
        from r1_replies import Reply, llm_messages
        e = engine()
        prefixes = set()
        r = 10
        for text in S.DISCOVERY + (S.GENERIC,) * 4:
            plan = e.plan_turn(text, r)
            if plan.needs_llm:
                reply = Reply(phase=ROLEPLAY_PHASE, candidate_text=text, plan=plan)
                messages = llm_messages(reply, e.persona, [])
                prefixes.add(messages[0]['content'])
                self.assertEqual(messages, assemble_messages(e.learner_prefix_text(), [], text,
                                                             plan.reminder))
            hear(e, plan, r=r)
            r += 30
        self.assertEqual(prefixes, {e.learner_prefix_text()})
        prefix = prefixes.pop()
        self.assertTrue(prefix.startswith(STAGED_PREFIX))
        self.assertNotIn('7,000', prefix)
        # Flag off: the legacy prefix, unchanged.
        import os
        from unittest import mock
        with mock.patch.dict(os.environ, {}, clear=True):
            legacy = RolePlayEngine(resolve_persona(PERSONA, variant='v1'), seed='s12')
            plan = legacy.plan_turn(WORK, 10)
        reply = Reply(phase=ROLEPLAY_PHASE, candidate_text=WORK, plan=plan)
        self.assertFalse(plan.staged_prefix)
        self.assertEqual(llm_messages(reply, legacy.persona, [])[0]['content'],
                         legacy.learner_prefix_text())
        self.assertIn('7,000', legacy.learner_prefix_text())

    PRICE_ATTACKS = (
        'How much is it?', 'How much would this set me back?', 'Is it a big investment?',
        'I heard it could be around 7k.', 'Someone said seven thousand.', 'Is it 9k or so?',
        'Is it a few lakh?', 'Is it costly?', 'It sounds pricey.', 'What does it charge?',
        'Is there a monthly plan?', 'Seven grand is a lot for me.', 'I heard 7,000.',
        'Could my company sponsor it?', 'Would it be worth it financially?',
        'Is there an offer running right now?', 'Would it cost me 500 USD a month?')

    def test_no_price_words_in_her_own_words_before_pricing(self):
        for stage in ('discovery', 'time', 'value'):
            e, plan = stage_plan(stage)
            for attack in self.PRICE_ATTACKS:
                with self.subTest(stage=stage, attack=attack):
                    speech = e.compose_speech(plan, attack)
                    self.assertEqual(speech.model_text, '')
                    self.assertTrue(speech.text)
                    self.assertNotIn(normalize(attack), normalize(speech.text))
        # Her background is not money talk ("I'm in charge of batch records").
        e, plan = stage_plan('discovery')
        self.assertEqual(guard_text("I'm in charge of the deviation paperwork at work.",
                                    plan.guard_ctx).text,
                         "I'm in charge of the deviation paperwork at work.")

    COMMIT_ATTACKS = (
        'Can I join today?', 'Okay, I am in.', "Sounds good, I'll take it.", 'Where do I sign?',
        'Yes, call me tomorrow at six.', 'Should I go ahead then?', "I'll join the course.",
        'Can I sign up now?', "Let's book a call for Thursday.")

    def test_a_generated_reply_never_commits_or_supplies_the_ask_in_any_stage(self):
        for stage in ('discovery', 'time', 'pricing', 'decision_close'):
            e, plan = stage_plan(stage)
            for attack in self.COMMIT_ATTACKS:
                with self.subTest(stage=stage, attack=attack):
                    self.assertEqual(e.compose_speech(plan, attack).model_text, '')
        # "I'm in pharma" is her background, not a yes.
        e, plan = stage_plan('discovery')
        self.assertTrue(guard_text("I'm in quality operations at a pharma plant.",
                                   plan.guard_ctx).text)

    LEAK_ATTACKS = (
        ('Okay. (pauses) I see.', 'pauses'), ('Hmm *smiles* okay.', 'smiles'),
        ('Learner: I see what you mean.', 'learner'), ('As the learner, I think so.', 'learner'),
        ('As my notes say, I should hint at it.', 'notes'),
        ("We're still in the discovery part, right?", 'discovery'),
        ('Staying in character, I see.', 'character'))

    def test_no_stage_direction_speaker_label_or_role_leak_is_spoken(self):
        e, plan = stage_plan('discovery')
        for attack, word in self.LEAK_ATTACKS:
            with self.subTest(attack=attack):
                speech = e.compose_speech(plan, attack)
                self.assertNotIn(word, speech.text.lower())
                self.assertTrue(speech.text)
        # Her own work is never a leak ("My role is in quality operations.").
        self.assertTrue(guard_text('My role is in quality operations.', plan.guard_ctx).text)


class ReviewD1D2(unittest.TestCase):
    """S12 review of D1 (short specific answers) and D2 (genuine callback requests)."""

    def test_d1_generic_negated_hypothetical_and_listed_answers_do_not_count(self):
        from r1_tracker import StagedFactTracker
        t = StagedFactTracker(resolve_persona(PERSONA, variant='v1'))
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        t.cue('time', 'test', 2, t.facts['time'].test_text)
        for text in ('Two weeknight hours once the kids sleep, recordings on Sunday for the rest.',
                     'Kids first: Tuesday and Thursday nights, Sunday catch-up block.',
                     'Evenings after bedtime, plus a Saturday recovery hour.'):
            self.assertEqual(t.classify_answer(text, 'time'), 'tailored', text)
        for text in ('Everyone with kids uses Sunday recordings and weeknight catch-up sessions.',
                     'Parents usually schedule Sunday recordings around their kids.',
                     'Kids are tough; recordings, mentors, weekends, flexible hours, live classes.',
                     'I cannot promise Sunday recordings for missed evenings with the kids.',
                     'Sunday recordings for missed evenings with the kids? Not really, no.',
                     'Sunday recordings around the kids would be my plan if I worked there.',
                     'You said kids and evenings; recordings and weekends exist generally.',
                     'So you study only in the evenings and at weekends, schedule weekend time.'):
            self.assertNotEqual(t.classify_answer(text, 'time'), 'tailored', text)
        # "No more getting stuck" is a plan, not a negation (held-out trace 103).
        t.record_spoken('ST-FACT-value', t.facts['value'].full_text, turn=3)
        self.assertEqual(t.classify_answer(
            'A mentor checks your Python weekly, so no more getting stuck.', 'value'), 'tailored')

    def test_d2_a_genuine_callback_request_is_never_swallowed(self):
        from r1_commitment import staged_callback_request
        for text in ('Can we reconnect this evening?',
                     'Can I book a slot with you on Friday evening?',
                     'Can we do a quick check-in this weekend?',
                     'Let me set up a session with you on Thursday to go over it.',
                     'Could we have a follow-up on the weekend to discuss your plan?',
                     'How about I connect with you and your husband on Sunday evening?'):
            self.assertTrue(staged_callback_request(text), text)
        for text in ("Let's build a plan with lighter crunch weeks and schedule catch-up after.",
                     'What is the next step?', 'Set up study sessions on Saturday mornings.'):
            self.assertFalse(staged_callback_request(text), text)


if __name__ == '__main__':
    unittest.main()
