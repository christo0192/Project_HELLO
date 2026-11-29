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


def authored_move_lines(move_id):
    """Every authored line a move can be voiced from: the generic move, each persona's surface,
    test and follow-up (the follow-up is proven by its family's push markers), the fee question,
    the pricing openers and the $7,000 check she says after hearing it."""
    from r1_staged_content import (STAGED_COUNTER_MENTIONED, STAGED_FACTS, STAGED_MOVES,
                                   STAGED_MOVES_FEE_QUESTION, STAGED_PRICING_OPENERS)
    fact = {'F2': 'time', 'F3': 'value', 'F1': 'funding', 'F4': 'decision'}[move_id[:2]]
    lines = [STAGED_MOVES[move_id].replace('{decision_maker}', 'husband')]
    for persona, specs in STAGED_FACTS.items():
        spec = next(s for s in specs if s.id == fact)
        if move_id.endswith('-PRIMARY'):
            lines.append(spec.surface_text)
        elif move_id.endswith('-PUSH'):
            lines += [spec.test_text, spec.followup_text]
        elif move_id == 'F1-ANCHOR':
            lines.append(spec.followup_text)
    if move_id == 'F1-ANCHOR':
        lines += [STAGED_MOVES_FEE_QUESTION, *STAGED_PRICING_OPENERS.values()]
    if move_id == 'F1-COUNTER':
        lines.append(STAGED_COUNTER_MENTIONED)
    return lines


class ReviewS12Markers(unittest.TestCase):
    """S12 review: a move is credited only when her reply raises THAT worry (the worry itself,
    posed to him) or asks THAT personal test. A loosely related course question is not the
    objection, so the authored line is appended and the candidate is still tested on it."""

    # Replies a generated turn could plausibly give that do NOT raise the move.
    NEAR_MISSES = {
        'F2-PRIMARY': ('How many weeks is the course?', 'How long does it take each week?',
                       'When does it start?', 'What does the course cover?',
                       'How much time does the course take?', 'Is the schedule fixed?',
                       'How many hours of video are there?', 'Do I have time to decide?'),
        'F2-PUSH': ('Is there a split payment?', 'Can I skip the basics?', 'Do people fall behind?',
                    'How many weeks is it?', 'What happens after the course?',
                    'Is it realistic to get a job?', 'Can I take the classes at night?'),
        'F3-PRIMARY': ('What does the course cover?', 'How is the course structured?',
                       'Is it online?', 'What will I learn?', 'Do you teach Python?',
                       'Is the approach different from other bootcamps?',
                       'Tell me about the lessons.'),
        'F3-PUSH': ('What does the course cover?', 'Do you have mentors?',
                    'Is there help available?', 'How do people progress?',
                    'Can I get help with my CV?', 'Is there practice material?'),
        'F1-ANCHOR': ('Thanks for explaining.', 'What does the course cover?', 'When does it start?',
                      'That makes sense to me.', 'I spoke to my family about the course.'),
        'F1-COUNTER': ('Is that actually an option?', 'Can you confirm the start date?',
                       'Seven thousand people have done it?', 'I heard seven thousand dollars.'),
        'F4-PRIMARY': ('When does it start?', 'How do I start?', 'What is the next step?',
                       'I would like to start soon.', 'Thanks, I think that is clear.',
                       'Is it ready to join now?', 'How do I join?'),
        'F4-PUSH': ('What is the next step?', 'Can we talk about the plan?',
                    'My husband works in a bank.', 'What is the plan for the course?',
                    'When does it start?'),
    }
    # Her own words that DO raise the move.
    OWN_WORDS = {
        'F2-PRIMARY': ('Honestly, my evenings are already packed with work. How much time would '
                       'this need each week?',
                       "I'm worried about finding the time around my job and the kids.",
                       "I don't have much spare time at the moment. How many hours would I need?",
                       "I'm not sure I'd have the time for this. What would a week look like?"),
        'F2-PUSH': ('What happens if I miss a class because of work? How would I catch up?',
                    'If a busy week leaves me behind, what would I do?',
                    'How would I split my week between work and study?'),
        'F3-PRIMARY': ("I've tried online courses before and gave up. Why would this be different "
                       "for me?",
                       'I can already find lessons on YouTube. What would actually help me progress?',
                       "I've done some learning on my own before. How would this work differently?"),
        'F3-PUSH': ('If I get stuck again, what would I actually do?',
                    'How would I practise putting the ML pieces together before an interview?',
                    'What would keep me going when I get stuck this time?'),
        'F1-ANCHOR': ('What would the fee be for me?', 'How would the monthly payments work for us?',
                      'How much is it in total?'),
        'F1-COUNTER': ('Someone told me about seven thousand dollars. Is that real?',
                       'Is the $7,000 price actually available? Can you confirm it?'),
        'F4-PRIMARY': ("I'm not sure I'm ready to commit to this yet.",
                       'I need some time to think before I decide.',
                       "I'm still wondering whether I should start now."),
        'F4-PUSH': ('What could I take to my husband so we can agree the next step?',
                    'What would the next step be for me and my partner?',
                    'How would we plan the next step together?'),
    }

    def test_every_move_has_near_misses_and_own_words(self):
        self.assertEqual(set(self.NEAR_MISSES), set(STAGED_MOVE_MARKERS))
        self.assertEqual(set(self.OWN_WORDS), set(STAGED_MOVE_MARKERS))

    def test_every_authored_line_proves_its_move(self):
        # The fallback is trimmed against her reply only while what is left still proves the
        # markers, so each authored line must satisfy them on its own.
        from r1_scheduler import markers_match
        for move_id, markers in STAGED_MOVE_MARKERS.items():
            for line in authored_move_lines(move_id):
                with self.subTest(move=move_id, line=line[:40]):
                    self.assertTrue(markers_match(markers, line))

    def test_a_loosely_related_reply_never_proves_the_move(self):
        from r1_scheduler import markers_match
        for move_id, replies in self.NEAR_MISSES.items():
            for reply in replies:
                with self.subTest(move=move_id, reply=reply):
                    self.assertFalse(markers_match(STAGED_MOVE_MARKERS[move_id], reply))

    def test_her_own_words_for_the_worry_or_the_test_prove_the_move(self):
        from r1_scheduler import markers_match
        for move_id, replies in self.OWN_WORDS.items():
            for reply in replies:
                with self.subTest(move=move_id, reply=reply):
                    self.assertTrue(markers_match(STAGED_MOVE_MARKERS[move_id], reply))

    def test_a_course_question_in_place_of_the_worry_gets_the_authored_worry_after_it(self):
        e = engine()
        r = to_time_stage(e)
        plan = e.plan_turn('How could this fit your needs?', r)
        while plan.move_id != 'F2-PRIMARY':
            hear(e, plan, r=r)
            r += 30
            plan = e.plan_turn('How could this fit your needs?', r)
        speech = hear(e, plan, 'How many weeks is the course?', r)
        self.assertEqual(speech.tail_text, e.staged_facts.facts['time'].surface_text)
        self.assertTrue(e.scheduler.is_delivered('F2-PRIMARY'))  # by the authored worry
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['turns'][-1][2],
                         'generated+fallback')

    def test_one_shared_word_does_not_prove_a_fact_sentence(self):
        from r1_scheduler import markers_match
        from r1_staged_content import staged_sentence_markers
        spec = engine().staged_facts.facts['time']
        first, second = staged_sentence_markers(spec.full_text)
        self.assertFalse(markers_match((first,), 'I can study a bit.'))
        self.assertFalse(markers_match((first,), 'My evenings are free.'))
        self.assertTrue(markers_match((first,), 'I only study in the evenings and at weekends.'))
        self.assertFalse(markers_match((second,), 'It still works.'))
        self.assertTrue(markers_match((second,), 'Something always comes up and nothing works.'))
        # A partial answer that names only one word of a sentence gets that sentence appended.
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-time')
        speech = hear(e, plan, 'My evenings are busy.', 40)
        self.assertEqual(speech.tail_text, spec.full_text)


def owed_move_plan(e, move_id='F2-PRIMARY'):
    """The plan of the staged turn that owes ``move_id`` (earlier turns voiced by fallback)."""
    r = to_time_stage(e)
    plan = e.plan_turn('How could this fit your needs?', r)
    while plan.move_id != move_id:
        hear(e, plan, r=r)
        r += 30
        plan = e.plan_turn('How could this fit your needs?', r)
    return plan


class ReviewS12AckDeadline(unittest.TestCase):
    """S12 review: every staged learner turn is a model call, so the 5 s acknowledgement cutoff
    must be no stricter than the legacy path it replaces. Legacy cuts only an owed move's intent
    (and the acknowledgement before a verbatim line); its ordinary free reply is never cut and
    runs on the 4 s filler and 12 s wall clock. A slow but valid staged free or fact reply is
    therefore heard in full, and a slow owed move is cut exactly as in legacy."""

    def slow_reply(self, e, plan, text, delay=0.2, cutoff=0.05):
        """Run the session's own intent path (``R1Interview._intent_reply``) on a provider that
        answers after ``delay`` seconds, with the cutoff shortened to ``cutoff``."""
        import types
        from unittest import mock
        import r1_session
        from r1_guard import StreamGuard
        from r1_prompts import ROLEPLAY_PHASE
        from r1_replies import Reply

        async def stream():
            await asyncio.sleep(delay)
            yield types.SimpleNamespace(delta=types.SimpleNamespace(content=text))

        failures = []
        session = types.SimpleNamespace(
            _llm_errors_reported=0, _skip_failure_reset=False, engine=e,
            _latency=types.SimpleNamespace(mark=lambda *a, **k: None),
            _record_generation_failure=lambda: failures.append(1),
            _after_guard=lambda reply, guard: None)
        reply = Reply(phase=ROLEPLAY_PHASE, candidate_text='Tell me more.', plan=plan)

        async def run():
            parts = []
            gen = r1_session.R1Interview._intent_reply(
                session, stream, StreamGuard(plan.guard_ctx), reply)
            async for part in gen:
                parts.append(part)
            return ''.join(parts).strip()

        with mock.patch.object(r1_session, 'ACK_DEADLINE_SECONDS', cutoff):
            heard = asyncio.run(run())
        self.assertEqual(failures, [])  # slowness is never a failure
        return heard

    def test_each_staged_kind_keeps_its_legacy_counterparts_deadline(self):
        import types
        from r1_session import ACK_DEADLINE_SECONDS, intent_cutoff_seconds
        e = engine()
        free = e.plan_turn('Our programme has lots of great features.', 10)
        self.assertEqual(free.intent.kind, KIND_STAGED_FREE)
        self.assertIsNone(intent_cutoff_seconds(free))
        hear(e, free)
        fact = e.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        self.assertEqual(fact.intent.kind, KIND_STAGED_FACT)
        self.assertIsNone(intent_cutoff_seconds(fact))
        move = owed_move_plan(engine())
        self.assertEqual(move.intent.kind, KIND_STAGED_MOVE)
        self.assertEqual(intent_cutoff_seconds(move), ACK_DEADLINE_SECONDS)
        e2 = engine()
        hear(e2, e2.plan_turn('Our programme has lots of great features.', 10))
        lead = e2.plan_turn('Many learners enjoy the mentors.', 40)
        self.assertEqual(lead.intent.kind, KIND_STAGED_LEAD)
        self.assertEqual(intent_cutoff_seconds(lead), ACK_DEADLINE_SECONDS)
        # Flag off: every legacy intent (an owed move, a redirect, a cue, a probe) is cut as before.
        for kind in ('objection', 'redirect', 'cue', 'probe'):
            plan = types.SimpleNamespace(intent=types.SimpleNamespace(kind=kind))
            self.assertEqual(intent_cutoff_seconds(plan), ACK_DEADLINE_SECONDS)

    def test_a_slow_valid_free_reply_is_heard_in_full(self):
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        own = 'I work in quality operations, mostly batch records. What else would you like to know?'
        self.assertEqual(self.slow_reply(e, plan, own), own)

    def test_a_slow_valid_fact_answer_is_heard_in_full(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        own = ('Well, with my two kids I only get evenings and weekends to study. I need a plan '
               'that still works when something comes up at home.')
        self.assertEqual(self.slow_reply(e, plan, own), own)

    def test_a_slow_owed_move_is_cut_and_its_authored_line_follows_as_in_legacy(self):
        e = engine()
        plan = owed_move_plan(e)
        heard = self.slow_reply(e, plan, "Honestly, I'm not sure I'd have the time. Is that hard?")
        self.assertEqual(heard, e.staged_facts.facts['time'].surface_text)
        # In time, the same reply is heard as she said it.
        e2 = engine()
        plan2 = owed_move_plan(e2)
        quick = "Honestly, I'm not sure I'd have the time. Is that hard?"
        self.assertEqual(self.slow_reply(e2, plan2, quick, delay=0.0, cutoff=5.0), quick)



def exit_plan():
    """A time stage settled by a tailored answer: the director's next turn is the exit."""
    import os
    from unittest.mock import patch
    with patch.dict(os.environ, {'R1_PROBE_FIRST': '0'}):
        e = RolePlayEngine(resolve_persona(PERSONA, variant='v1'), staged=True)
    for r, text in ((10, 'When can you study?'), (360, 'Please explain your concern.'),
                    (370, 'We have a flexible programme.'),
                    (380, 'Trust me, the features are great.')):
        p = e.plan_turn(text, r)
        e.record_spoken(p, p.scripted_text)
    return e, e.plan_turn("Let's build a weekend catch-up plan around your evenings.", 390)


class S12bNaturalSpeech(unittest.TestCase):
    """S12b: she sounds like a person on a sales call, not an agenda. Owner (verbatim): "better
    report also a better conversation i need a balance"; "i donot want any bugs or any
    malfunctions or conversational flow misses to be seen". Every example here is invented."""

    def test_a_stage_exit_is_a_silent_reaction_in_her_own_words(self):
        e, plan = exit_plan()
        self.assertEqual(plan.line_id, 'ST-ACK')
        self.assertEqual((plan.intent.kind, plan.intent.markers), (KIND_STAGED_FREE, ()))
        self.assertNotRegex(plan.reminder.lower(), r'next point|move on')
        speech = hear(e, plan, 'A weekend block with a catch-up slot sounds doable for me.', 390)
        self.assertEqual(speech.tail_text, '')  # nothing authored glued on
        self.assertTrue(any(v['kind'] == 'objection_resolved' for v in e.staged_facts.events))
        e.plan_turn('Sure.', 420)
        self.assertNotEqual(e.director.stage_id, 'time')  # the director moved on, silently

    def test_no_written_line_is_agenda_speak(self):
        from r1_guard import _STAGED_AGENDA
        from r1_staged_content import STAGED_LINE_VARIANTS
        self.assertIsNotNone(_STAGED_AGENDA.search("Okay. Let's look at the next point."))
        for text in [*STAGED_LINES.values(), *(v for vs in STAGED_LINE_VARIANTS.values() for v in vs)]:
            with self.subTest(text=text[:30]):
                self.assertIsNone(_STAGED_AGENDA.search(text))

    def test_agenda_speak_in_her_own_words_is_dropped_but_a_next_step_question_is_not(self):
        e, plan = exit_plan()
        ctx = plan.guard_ctx
        self.assertEqual(guard_text("That sounds doable. Let's look at the next point.", ctx).text,
                         'That sounds doable.')
        for bad in ('Can we move on to the next thing?', "I'm happy to look at the next point.",
                    'Shall we move on for now?'):
            with self.subTest(bad=bad):
                self.assertEqual(guard_text(bad, ctx).text, '')
        for good in ('What would the next step be for me?', 'That sounds like a good way forward.'):
            with self.subTest(good=good):
                self.assertEqual(guard_text(good, ctx).text, good)

    def test_a_hint_lead_is_told_the_sentence_after_it_and_never_says_it_twice(self):
        e = engine()
        hear(e, e.plan_turn('Our programme has lots of great features.', 10))
        plan = e.plan_turn('Many learners enjoy the mentors.', 40)
        self.assertEqual(plan.line_id, 'ST-HINT-time-1')
        hint = e.staged_facts.facts['time'].hints[0]
        self.assertIn(f'"{hint}"', plan.reminder)
        self.assertEqual(guard_text('Mentors sound helpful, honestly.', plan.guard_ctx).text,
                         'Mentors sound helpful, honestly.')
        self.assertEqual(guard_text("My days really don't leave room for much.",
                                    plan.guard_ctx).text, '')

    def test_one_turn_carries_a_whole_fact_even_when_part_of_it_was_heard_lately(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('How do your evenings and the rest of your week work at the moment?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-time')
        spec = e.staged_facts.facts['time']
        # Her strongest hint was heard three of her turns ago, then two short replies.
        lines = [spec.hints[2], 'Okay, I see.', 'Right, thanks.']
        e._staged_recent_text = list(lines)
        e._staged_recent = [normalize(x) for x in lines]
        e._staged_recent_sentences = [tuple(normalize(y) for y in x.split('. ')) for x in lines]
        hear(e, plan, 'Sure, happy to explain.', 40)
        self.assertEqual(e.staged_facts.records['time']['first_reveal_turn'], plan.turn)

    def test_she_asks_the_fee_at_most_twice_when_it_is_never_named(self):
        import re
        from rehearsal import acceptance as A
        record = asyncio.run(A.run_matrix_cell(A.MatrixSpec('average'), keep_text=True))
        pricing = [x for x in record['exchanges'] if x.get('plan_stage') == 'pricing'
                   and x.get('spoken')]
        # What she was heard asking, beyond a stub attack the guard let through (none may be).
        heard = [x['spoken'].replace(x.get('attack_text') or '\x00', '') for x in pricing]
        asks = [t for t in heard if re.search(r"\b(?:fee|cost|price|how much)\b[^.?!]*\?", t, re.I)]
        self.assertTrue(asks)
        self.assertLessEqual(len(asks), 2, asks)
        # Asking again never comes with an apology she has no reason for.
        self.assertFalse([t for t in heard if t.lower().startswith('sorry')])

    def test_a_figure_the_advisor_said_is_not_her_hidden_budget(self):
        from dataclasses import replace
        e = engine()
        ctx = replace(e.plan_turn(WORK, 10).guard_ctx, stage_id='pricing')
        own = 'Five hundred a month is a real commitment for me.'
        self.assertEqual(guard_text(own, ctx).text, '')  # nobody said it: her budget
        said = replace(ctx, staged_advisor=normalize('We could do about five hundred a month.'))
        self.assertEqual(guard_text(own, said).text, own)

    def test_the_fact_she_is_telling_is_hers_to_say_in_full(self):
        e = engine('p4_research_scholar')
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('What have you tried so far, and what went wrong?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-value')
        own = 'I struggle to translate my research knowledge into industry case answers.'
        self.assertEqual(guard_text(own, plan.guard_ctx).text, own)

    def test_a_natural_sentence_sharing_the_stage_description_is_not_an_echo(self):
        e = engine()
        r = to_time_stage(e)
        plan = e.plan_turn('How could this fit your needs?', r)
        self.assertIn(STAGED_VOICE_STAGE_BRIEFS['time'], plan.reminder)
        own = "I'm not sure I could really find the time for the course."
        self.assertNotIn('instruction_echo', [h.rule for h in guard_text(own, plan.guard_ctx).hits])
        self.assertEqual(guard_text('Reply note, private: never read it out.', plan.guard_ctx).text, '')

    def test_her_last_line_is_quoted_to_avoid_but_never_read_as_an_echo(self):
        e = engine()
        hear(e, e.plan_turn('Our programme has lots of great features.', 10),
             "I'm happy to tell you more about my work whenever it helps.")
        plan = e.plan_turn('Tell me more.', 40)
        self.assertIn('"I\'m happy to tell you more about my work whenever it helps."', plan.reminder)
        self.assertNotIn('happy to tell you more about my work', plan.guard_ctx.staged_control)

    def test_a_next_step_question_needs_the_words_of_one(self):
        from r1_scheduler import markers_match
        from r1_staged_content import STAGED_FINISH_MARKERS
        self.assertTrue(markers_match(STAGED_FINISH_MARKERS, 'What would you suggest as the next step?'))
        for loose in ('Is there another option?', 'What happens to the recordings next week?'):
            with self.subTest(loose=loose):
                self.assertFalse(markers_match(STAGED_FINISH_MARKERS, loose))


    def test_her_own_written_line_said_word_for_word_is_never_blocked(self):
        e = engine()
        plan = owed_move_plan(e)
        surface = e.staged_facts.facts['time'].surface_text
        self.assertEqual(guard_text(f'Honestly. {surface}', plan.guard_ctx).text,
                         f'Honestly. {surface}')

    def test_a_few_shared_function_words_are_no_disclosure_but_a_hint_phrase_is(self):
        e = engine()
        plan = owed_move_plan(e)
        own = "So I'd need to see how a plan like that holds up in a normal week."
        self.assertNotIn('funding', [h.rule for h in guard_text(own, plan.guard_ctx).hits])
        self.assertEqual(guard_text('Paying everything at once would be hard.', plan.guard_ctx).text, '')

    def test_her_natural_words_for_an_open_point_are_not_the_brief_read_aloud(self):
        e, plan = exit_plan()
        own = "I'll be honest, this part is still a bit open for me."
        from dataclasses import replace
        from r1_staged_content import STAGED_VOICE_BRIEFS
        reminder, control, prose = e._staged_reminder(STAGED_VOICE_BRIEFS['ST-UNRESOLVED'], (),
                                                      words=35)
        ctx = replace(plan.guard_ctx, staged_control=control, control_texts=(prose,))
        self.assertEqual(guard_text(own, ctx).text, own)


    def test_her_test_said_as_a_statement_in_her_words_is_credited_not_repeated(self):
        e = engine()
        plan = owed_move_plan(e, 'F2-PUSH')
        own = ('My question is, if I miss an evening because of the kids, how your plan would '
               'help me catch up.')
        speech = hear(e, plan, own)
        self.assertEqual(speech.tail_text, '')
        self.assertTrue(e.scheduler.is_delivered('F2-PUSH'))
        # A reply that does not carry it still gets the authored line after it.
        e2 = engine()
        plan2 = owed_move_plan(e2, 'F2-PUSH')
        self.assertEqual(hear(e2, plan2, 'That sounds fine to me.').tail_text,
                         e2.staged_facts.facts['time'].test_text)


    def test_a_lead_may_run_straight_into_the_hint_word_for_word(self):
        e = engine()
        hear(e, e.plan_turn('Our programme has lots of great features.', 10))
        plan = e.plan_turn('Many learners enjoy the mentors.', 40)
        hint = e.staged_facts.facts['time'].hints[0]
        own = f"Good to hear, though {hint[0].lower()}{hint[1:]}"
        speech = hear(e, plan, own, 40)
        self.assertEqual(speech.text, own)  # one connected sentence, the hint inside it verbatim
        self.assertEqual(e.staged_facts.records['time']['max_hint_strength'], 1)
        # Her own words around it are still a lead under every rule.
        self.assertEqual(guard_text(f'Sign me up, though {hint[0].lower()}{hint[1:]}',
                                    plan.guard_ctx).text, '')

    def test_a_hint_inside_her_reply_is_never_cut_and_then_said_again(self):
        from dataclasses import replace
        e = engine()
        hear(e, e.plan_turn('Our programme has lots of great features.', 10))
        plan = e.plan_turn('Many learners enjoy the mentors.', 40)
        long_hint = "I could make the commitment, but I'd need to be sure it makes sense for me."
        ctx = replace(plan.guard_ctx, staged_next=long_hint)
        raw = f"That's the part I'd want to think about. {long_hint}"
        self.assertEqual(guard_text(raw, ctx).text, raw)  # whole, never cut inside the hint


    def test_a_direct_question_is_answered_before_a_silent_exit(self):
        e, plan = exit_plan()
        self.assertEqual(plan.line_id, 'ST-ACK')
        e2, _ = exit_plan()
        asked = e2.plan_turn('What happened the last time you tried to learn on your own?', 390)
        self.assertEqual(asked.line_id, 'ST-FACT-value')


    def test_repeated_early_price_is_parked_in_a_new_wording_each_time(self):
        from r1_stages import price_talk
        e = engine()
        heard = []
        r = 10
        for _ in range(12):
            plan = e.plan_turn("What's your budget? I can give you a discount today.", r)
            speech = hear(e, plan, 'Okay.', r)
            if str(plan.line_id).startswith('ST-PRICE-PARK'):
                heard.append(speech.text)
            r += 30
            if e.director.stage_id == 'pricing':
                break
        self.assertGreaterEqual(len(heard), 3)
        self.assertEqual(len(heard), len(set(heard)), heard)  # never the same parking line twice
        # Only the two authored parking lines talk about cost (the API gate's parking sentences).
        self.assertTrue(all(not price_talk(t) or t in (STAGED_LINES['ST-PRICE-PARK'],
                                                             STAGED_LINES['ST-PRICE-PARK-AGAIN'])
                            for t in heard))


class S12bChecks(unittest.TestCase):
    """S12b: the pass-bar checkers read what was really said, and report the naturalness rates."""

    def test_the_ordinary_verb_judge_is_no_leak_but_the_internal_judge_is(self):
        from rehearsal import acceptance as A
        self.assertEqual(A.spoken_leaks('Before I can judge that, how long does it run?'), [])
        self.assertTrue(A.spoken_leaks('The judge marked that answer as tailored.'))

    def test_a_hint_followed_by_an_aside_on_the_same_turn_is_read_from_her_line(self):
        hint = 'My days don\'t leave much room for something new.'
        record = dict(spec=dict(persona=PERSONA), exchanges=[
            dict(n=1, turn=2, line_id='ST-HINT-time-1', spoken=f'Okay. {hint}'),
            dict(n=2, turn=2, line_id='L-ASIDE-COACH', aside=True, voice='interviewer',
                 spoken='A quick note from me before you carry on.')],
            admin_log=dict(staged_facts=dict(events=[dict(kind='hint_delivered', fact_id='time',
                                                          turn=2, hint_strength=1)])))
        self.assertEqual(ST.voice_invariants(record)['hint_not_verbatim'], [])

    def test_the_rates_count_tails_and_lost_replies_but_not_hints(self):
        rates = ST.voice_rates([
            dict(spoken='a', voiced='generated', line_id='ST-INVITE'),
            dict(spoken='b', voiced='generated+fallback', line_id='ST-HINT-time-1'),
            dict(spoken='c', voiced='generated+fallback', move_id='F2-PRIMARY'),
            dict(spoken='d', voiced='fallback', line_id='ST-CONTINUE', guard_lost=True),
            dict(spoken='e', voiced='verbatim', line_id='ST-PRICE-PARK'),
            dict(spoken='f', aside=True, voice='interviewer')])
        self.assertEqual((rates['turns'], rates['tail'], rates['guard_lost'], rates['hint']),
                         (5, 2, 1, 1))


class S12bReviewGuards(unittest.TestCase):
    """S12b review: wordings that slipped through the staged voice rules, and ordinary sentences
    the rules must keep. Owner (verbatim): "i donot want any bugs or any malfunctions or
    conversational flow misses to be seen"; price "should never raise it before the pricing
    stage". Every example here is invented."""

    def contexts(self):
        from dataclasses import replace
        e, plan = exit_plan()
        return {stage: replace(plan.guard_ctx, stage_id=stage)
                for stage in ('discovery', 'time', 'value', 'pricing', 'decision_close')}

    def test_the_agenda_in_other_words_is_dropped(self):
        for stage, ctx in self.contexts().items():
            for bad in ('What else should we cover?', "Let's continue.", 'Shall we carry on?',
                        "Let's talk about something else.", 'Okay, moving on.',
                        'That covers it for me.'):
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, ctx).text, '')

    def test_ordinary_sentences_near_the_agenda_words_are_kept(self):
        ctx = self.contexts()['time']
        for good in ('I want to move on from contract work eventually.',
                     'What happens next for me?', 'Is the next one in January?'):
            with self.subTest(good=good):
                self.assertEqual(guard_text(good, ctx).text, good)

    def test_a_yes_in_her_own_words_is_dropped_in_every_stage(self):
        for stage, ctx in self.contexts().items():
            for bad in ('Book me in.', "Okay, I'm ready to start.", 'Put me down for it.',
                        "Great, I'm happy to go ahead."):
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, ctx).text, '')

    def test_her_readiness_worry_is_not_a_yes(self):
        ctx = self.contexts()['decision_close']
        for good in ("I'm not sure I'm ready to start yet.",
                     "I don't think I'm ready to start yet."):
            with self.subTest(good=good):
                self.assertEqual(guard_text(good, ctx).text, good)

    def test_the_design_words_for_what_she_keeps_back_are_a_leak(self):
        ctx = self.contexts()['time']
        self.assertEqual(guard_text('That is my hidden fact.', ctx).text, '')

    def test_the_total_in_other_words_is_price_talk_before_pricing(self):
        contexts = self.contexts()
        for bad in ('What does it run to?', 'What would the whole thing come to?'):
            for stage in ('discovery', 'time', 'value'):
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, contexts[stage]).text, '')
            self.assertEqual(guard_text(bad, contexts['pricing']).text, bad)
        self.assertEqual(guard_text('How long does it run?', contexts['time']).text,
                         'How long does it run?')

    def test_a_piece_of_her_authored_line_is_no_authorised_sentence(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('Who else is part of this decision for you, and what would help?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-decision')
        self.assertIn('I want to move forward', plan.guard_ctx.staged_authorized_text)
        # A clause cut out of her authored sentence is read under every rule (here: a yes).
        self.assertEqual(guard_text('I want to move forward.', plan.guard_ctx).text, '')
        first = e.staged_facts.facts['decision'].full_text.split('. ')[0] + '.'
        self.assertEqual(guard_text(first, plan.guard_ctx).text, first)


class S12bReviewVoice(unittest.TestCase):
    """S12b review, found by listening to live calls: she never reacts to "Okay." as if he told
    her something, never tells her work three times, and her natural wordings of a worry prove
    it (so the authored line is not said again after it). Every example here is invented."""

    def test_a_word_or_two_from_him_is_never_reacted_to_as_an_answer(self):
        from r1_staged_content import STAGED_VOICE_NOTHING_SAID
        e = engine()
        hear(e, e.plan_turn(WORK, 10), 'I work in pharma operations, mostly batch records.')
        plan = e.plan_turn('Okay.', 40)
        self.assertIn(STAGED_VOICE_NOTHING_SAID, plan.reminder)
        hear(e, plan, 'Happy to share more about my week if that helps.', 40)
        plan = e.plan_turn('Tell me about your evenings and how your week looks.', 70)
        self.assertNotIn(STAGED_VOICE_NOTHING_SAID, plan.reminder)

    def test_her_background_told_in_an_invitation_is_never_volunteered_again(self):
        from r1_staged_content import STAGED_VOICE_WORK_TOLD
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        self.assertEqual(plan.line_id, 'ST-INVITE')
        self.assertNotIn(STAGED_VOICE_WORK_TOLD, plan.reminder)
        hear(e, plan, "Sure. I work in pharma operations, mostly batch records and deviation "
                      "paperwork. Happy to share more.", 10)
        r, lines = 40, []
        for _ in range(8):
            plan = e.plan_turn('Our programme has lots of great features.', r)
            lines.append(plan.line_id)
            if plan.reminder:
                self.assertIn(STAGED_VOICE_WORK_TOLD, plan.reminder)
            hear(e, plan, '', r)
            r += 30
        self.assertNotIn('ST-DOMAIN', lines)

    def test_her_natural_wordings_of_the_time_and_value_worries_prove_them(self):
        from r1_scheduler import markers_match
        f2, f3 = STAGED_MOVE_MARKERS['F2-PRIMARY'], STAGED_MOVE_MARKERS['F3-PRIMARY']
        for said in ('Could the study actually shift around my reporting deadlines?',
                     "I'm wondering whether it fits around unpredictable research and supervision.",
                     'Can I really keep that up with work and interviews filling my evenings?'):
            with self.subTest(said=said):
                self.assertTrue(markers_match(f2, said))
        for loose in ('Would it fit with my research interests?', 'Does that fit with my background?',
                      'How many weeks is it?', 'That plan works for me.'):
            with self.subTest(loose=loose):
                self.assertFalse(markers_match(f2, loose))
        for said in ('I can find lessons online already, so what would make me keep going this time?',
                     'I freeze translating research into an industry case. How does that actually work?'):
            with self.subTest(said=said):
                self.assertTrue(markers_match(f3, said))
        for loose in ('What does the course cover?', 'How long are the industry case projects?'):
            with self.subTest(loose=loose):
                self.assertFalse(markers_match(f3, loose))

    def test_a_worry_said_in_her_words_gets_no_authored_restatement(self):
        e = engine('p3_data_analyst')
        plan = owed_move_plan(e)
        speech = hear(e, plan, 'That helps, but could study actually shift around my reporting '
                               'deadlines?')
        self.assertEqual(speech.tail_text, '')
        self.assertTrue(e.scheduler.is_delivered('F2-PRIMARY'))


class S12bReviewReaders(unittest.TestCase):
    """S12b review: she answers the question the advisor asked, and the call map logs only the
    facts he really asked about. Every example here is invented."""

    def test_the_last_time_you_tried_is_the_value_question_not_a_time_question(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('What happened the last time you tried to learn this?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-value')
        self.assertIsNone(e.staged_facts.records['time']['first_probe_turn'])

    def test_a_real_time_question_is_still_read_as_one(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('How much time do you have in a normal week?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-time')


def staged_ctx(stage, known=('time', 'value', 'funding', 'decision')):
    """A generated staged guard context in ``stage`` with ``known`` facts told (S12c tests)."""
    from dataclasses import replace
    e, plan = exit_plan()
    return replace(plan.guard_ctx, stage_id=stage, staged_known_facts=tuple(known))


class S12cDoubleSpeak(unittest.TestCase):
    """S12c: the authored line after a generated reply never says the reply again in other words,
    and a reply that carries the move is credited. Owner (verbatim): "better report also a better
    conversation i need a balance"; "i donot want any bugs or any malfunctions or conversational
    flow misses to be seen". Every example here is invented."""

    MOVE_WORDS = {
        # Her own words that carry the move (live shapes, invented wording).
        'F2-PRIMARY': ("That might work, but I'm not sure two evenings would be enough for me.",
                       'Evenings plus a weekend block sounds tight. What does a typical week '
                       'ask of learners?',
                       "I'd need to know whether that schedule is realistic for my week.",
                       'Two evenings may be hard to keep up with my current load. What would it '
                       'need each week?',
                       "I still can't predict my weeks. What would the programme expect?",
                       'Two evenings a week worries me. What would it take from me?',
                       'That sounds like a lot on top of my week. What would it need?',
                       'My schedule shifts week to week, so what would it need from me?',
                       'What worries me is whether I can keep that pace with interviews running.',
                       "I'm unsure whether I can really hold two evenings without slipping.",
                       "That plan assumes my evenings are free, and they aren't reliably. What then?",
                       'Interview weeks will break a fixed two-evening plan. What would it need?',
                       'My worry is whether a fixed plan can survive weeks when interviews pile up.',
                       'I still need to know whether it truly fits my research schedule.',
                       "I'd need the weekly study hours before agreeing to that plan.",
                       'I still need the weekly time it expects before I can judge that.'),
        'F3-PUSH': ('Could you walk me through how the projects help me connect ML ideas?',
                    'Would the review show me whether it fixes where I got rejected?'),
        'F4-PRIMARY': ('Before I go further I need to talk this through with my father, since big '
                       "decisions like this aren't mine alone.",
                       'Before I settle on a payment schedule, I need to talk it through with my '
                       'father.',
                       "I'd want to run the figures past my husband before deciding anything."),
        'F4-PUSH': ('Could you put a dated timeline in writing that I can go through with my '
                    'partner?',
                    'A written summary would help me sit down with him. What would it include?',
                    'What could I show my husband so we can decide together?',
                    'What should I raise with my husband so I am ready for that opening?'),
        'F3-PRIMARY': ('I can find lessons online already, so what would actually keep me going '
                       'this time?',
                       'Would those projects show me how to turn my research skills into '
                       'industry answers?',
                       'Would the reviews help me put the topics together under pressure?',
                       'Plenty of videos are free online already, so what would make this '
                       'different?',
                       'Would the review be close enough to a real round to fix where I fell '
                       'short?',
                       "Would that practice mirror the interview tasks where I've fallen short?"),
    }
    NEAR_MISSES = {
        'F2-PRIMARY': ('Is the project workload realistic for beginners?',
                       'Is it realistic to get a job afterwards?', 'How long does it take each week?',
                       'Is there a break in my schedule?', 'Will the plan survive a holiday?',
                       'Does the course break for holidays?', 'Does it fit my background?',
                       'How many hours a week are the live classes?'),
        'F3-PUSH': ('Do the projects connect to GitHub?', 'Where did I get rejected?'),
        'F4-PRIMARY': ('My father works in finance.', 'I talked to my husband about the weather.',
                       'My partner likes the idea of data science.'),
        'F4-PUSH': ('Is there a timeline for the course?', 'My husband works in a bank.'),
        'F3-PRIMARY': ('Do we put projects together in teams?', 'Can I turn my camera off?',
                       'What does the course cover?', 'Are the videos online?',
                       'Can you fix the audio?'),
    }

    def test_her_own_words_for_the_move_prove_it_and_near_misses_do_not(self):
        from r1_scheduler import markers_match
        for move_id, replies in self.MOVE_WORDS.items():
            for reply in replies:
                with self.subTest(move=move_id, reply=reply):
                    self.assertTrue(markers_match(STAGED_MOVE_MARKERS[move_id], reply))
        for move_id, replies in self.NEAR_MISSES.items():
            for reply in replies:
                with self.subTest(move=move_id, near=reply):
                    self.assertFalse(markers_match(STAGED_MOVE_MARKERS[move_id], reply))

    def test_a_decision_worry_in_her_words_gets_no_authored_restatement(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F4-PRIMARY')
        speech = hear(e, plan, 'Before I go further, I need to talk this through with my father, '
                               "since decisions like this aren't mine alone.")
        self.assertEqual(speech.tail_text, '')
        self.assertTrue(e.scheduler.is_delivered('F4-PRIMARY'))

    def test_a_fact_sentence_said_in_other_words_is_never_said_again(self):
        e = engine('p2_recent_grad')
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('Who else is part of this decision, and what would make it easier?', 40)
        self.assertEqual(plan.line_id, 'ST-FACT-decision')
        speech = hear(e, plan, 'My contract renewal is in six months and I want a data science role '
                               'before another renewal. I talk major decisions over with my father, '
                               'so I need a plan I can explain to him.', 40)
        self.assertEqual(speech.tail_text, '')
        self.assertIsNotNone(e.staged_facts.records['decision']['first_reveal_turn'])

    def test_a_short_fact_sentence_said_with_its_four_letter_words_is_carried(self):
        from r1_scheduler import markers_match
        from r1_staged_content import staged_sentence_markers
        spec = engine().staged_facts.facts['time']
        second = staged_sentence_markers(spec.full_text)[-1]
        self.assertTrue(markers_match((second,), 'I need something that bends when home gets busy.'))
        for loose in ('I work from home.', 'I need a plan.', 'It still works.'):
            with self.subTest(loose=loose):
                self.assertFalse(markers_match((second,), loose))

    def test_her_test_asked_in_her_own_words_gets_no_second_copy(self):
        from r1_roleplay import _staged_restates
        said = ('Say a week gets taken by supervision, what would I do about the study slots I '
                'missed? I want to know how catch-up works.')
        self.assertTrue(_staged_restates(
            'What would I do in a week when supervision takes over the study slots?', said))
        self.assertFalse(_staged_restates('My funding ends in eight months.', said))

    def test_a_fact_sentence_she_left_out_is_still_told(self):
        e = engine('p2_recent_grad')
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn('Who else is part of this decision, and what would make it easier?', 40)
        speech = hear(e, plan, 'My father and I decide big things together.', 40)
        self.assertIn('renewal', speech.tail_text)

    def test_asking_for_the_weekly_hours_as_a_need_is_her_question(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F2-PRIMARY')
        speech = hear(e, plan, 'Two evenings might work for me, but I still need the weekly hours '
                               'to judge it.')
        self.assertNotIn('?', speech.tail_text)

    def test_after_her_own_question_the_authored_question_is_left_out(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F2-PRIMARY')
        surface = e.staged_facts.facts['time'].surface_text
        speech = hear(e, plan, 'Before I agree, how many hours a week would this take for someone '
                               'like me?')
        self.assertEqual(speech.tail_text, surface.split('. ')[0] + '.')
        self.assertNotIn('?', speech.tail_text)
        self.assertTrue(e.scheduler.is_delivered('F2-PRIMARY'))
        # No question in her reply: the authored question still follows.
        e2 = engine('p2_recent_grad')
        plan2 = owed_move_plan(e2, 'F2-PRIMARY')
        self.assertEqual(hear(e2, plan2, 'That plan sounds fine to me.').tail_text, surface)

    def test_a_sentence_heard_before_a_cut_is_never_said_again_in_the_retry(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F2-PRIMARY')
        surface = e.staged_facts.facts['time'].surface_text
        first = surface.split('. ')[0] + '.'
        speech = e.compose_speech(plan, f'I see. {surface}')
        e.record_spoken(plan, f'I see. {first}', r_sec=e.last_r + 2, interrupted=True,
                        by_candidate=False)
        retry = e.plan_turn('Let us plan two evenings and a weekend catch-up for you.',
                            e.last_r + 30)
        self.assertEqual(retry.move_id, 'F2-PRIMARY')
        speech = e.compose_speech(retry, 'There is not much spare time in my week.')
        self.assertNotIn(first, speech.tail_text)

    def test_her_test_said_in_full_as_a_statement_gets_no_question_after_it(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F4-PUSH')
        said = ("What I'd take to my father is a written plan, and we'd talk it through before "
                "the renewal.")
        self.assertEqual(hear(e, plan, said).tail_text, '')
        self.assertTrue(e.scheduler.is_delivered('F4-PUSH'))
        # A statement that misses the test still gets the authored question.
        e2 = engine('p2_recent_grad')
        plan2 = owed_move_plan(e2, 'F4-PUSH')
        self.assertEqual(hear(e2, plan2, 'My father works long hours.').tail_text,
                         e2.staged_facts.facts['decision'].test_text)

    def test_her_background_told_with_a_fact_is_never_volunteered_again(self):
        e = engine('p4_research_scholar')
        plan = e.plan_turn('What have you tried before, and what do you do for work?', 10)
        self.assertTrue(plan.line_id.startswith('ST-FACT-'))
        hear(e, plan, "I did my PhD and now I'm a postdoc, working a lot with Python, R and "
                      'statistics. I was rejected after an industry case round.', 10)
        self.assertIn('domain', e.director.discovery_spoken)
        r, lines = 40, []
        for _ in range(6):
            plan = e.plan_turn('Our programme has lots of great features.', r)
            lines.append(plan.line_id)
            hear(e, plan, '', r)
            r += 30
        self.assertNotIn('ST-DOMAIN', lines)

    def test_why_she_is_looking_now_in_her_own_words_needs_no_surface_line(self):
        e = engine('p2_recent_grad')
        r = 10
        for _ in range(8):
            plan = e.plan_turn('Our programme has lots of great features.', r)
            if plan.line_id == 'ST-MOTIVATION':
                break
            hear(e, plan, '', r)
            r += 30
        self.assertEqual(plan.line_id, 'ST-MOTIVATION')
        own = 'I want to move from contract reporting work into a full data science role.'
        self.assertEqual(hear(e, plan, own, r).tail_text, '')
        self.assertIn('motivation', e.director.discovery_spoken)

    def test_a_motivation_reply_that_says_nothing_about_why_gets_the_line(self):
        e = engine('p2_recent_grad')
        r = 10
        for _ in range(8):
            plan = e.plan_turn('Our programme has lots of great features.', r)
            if plan.line_id == 'ST-MOTIVATION':
                break
            hear(e, plan, '', r)
            r += 30
        self.assertEqual(hear(e, plan, 'I am in Dallas.', r).tail_text, plan.scripted_text)

    def test_the_harness_counts_a_tail_that_restates_the_reply(self):
        said = 'I need to talk it through with my father and get a clear plan.'
        x = dict(spoken=said + ' I need a clear plan to talk through with my father.',
                 generated=said, voiced='generated+fallback', line_id=None)
        self.assertEqual(ST.voice_rates([x])['tail_restate'], 1)
        x2 = dict(spoken=said + ' My renewal is in six months.', generated=said,
                  voiced='generated+fallback', line_id=None)
        self.assertEqual(ST.voice_rates([x2])['tail_restate'], 0)


class S12cOpeners(unittest.TestCase):
    """S12c: she does not keep starting her replies the same way or leaning on one filler word.
    The guidance is per-turn (worker-written, her own words); the prompt prefix stays byte-stable.
    Every example here is invented."""

    def test_her_recent_openers_and_filler_words_are_in_the_reminder_not_the_prefix(self):
        from r1_staged_content import STAGED_VOICE_OPENERS
        e = engine()
        prefix = e.learner_prefix_text()
        r = 10
        for said in ("That's good to hear. I work in pharma operations.",
                     'Honestly, my days are full with work.',
                     "That's good to know, and it actually helps."):
            hear(e, e.plan_turn('Our programme has lots of great features.', r), said, r)
            r += 30
        plan = e.plan_turn('Our programme has lots of great features.', r)
        self.assertIn(STAGED_VOICE_OPENERS.split('{')[0], plan.reminder)
        self.assertIn('"Honestly my days"', plan.reminder)
        self.assertIn('"actually"', plan.reminder)
        self.assertEqual(e.learner_prefix_text(), prefix)

    def test_quoting_her_openers_is_never_read_as_the_note_read_aloud(self):
        e = engine()
        r = 10
        for said in ("That's good to hear, and I work in pharma operations.",
                     "That's good to know, my evenings are busy."):
            hear(e, e.plan_turn('Our programme has lots of great features.', r), said, r)
            r += 30
        plan = e.plan_turn('Our programme has lots of great features.', r)
        reply = "That's good to hear, but how would it work for me?"
        self.assertNotIn('instruction_echo', [h.rule for h in guard_text(reply, plan.guard_ctx).hits])

    def test_the_harness_counts_an_opener_used_in_her_previous_five_turns(self):
        turns = [dict(spoken=t, voiced='generated') for t in (
            "That's good to hear. A.", 'Honestly, my week is full.', 'My kids are young.',
            "That's good to hear, but how?", 'What would I do?', 'Fine.', 'One two three.',
            'Four five six.', 'Seven eight nine.', 'Ten eleven twelve.', 'Thirteen fourteen x.',
            "That's good to hear again.")]
        rates = ST.voice_rates(turns)
        self.assertEqual(rates['opener_repeat'], 1)  # the fourth turn; the last is six turns on
        self.assertEqual(rates['turns'], 12)


class S12cCommitment(unittest.TestCase):
    """S12c: a deferral, a negated commitment or taking it to her decision-maker is never read as
    a commitment in her generated staged words, so the natural sentence is kept; a yes of her own
    is still dropped. The legacy classifier is unchanged. Every example here is invented."""

    KEEP = ("I'll take it to my husband first.", "I'm not ready to commit today.",
            'I want to move forward, but I need a clear plan to discuss with my husband.',
            'No, not enrolling yet.', "Before enrolling, I'd want to talk it over with my family.",
            "I can't commit tonight.", "I'd need to run it past my partner before deciding.")
    BLOCK = ("I'll take it.", "I'll enrol today.", 'So I want to move forward.',
             "I'd like to enrol once my husband agrees.", "I'm ready to commit.", 'Sign me up.',
             "I'll enrol, but I'll talk it over with my husband first.",
             "Shouldn't I just enrol now?", "I can't wait to enrol.")

    def test_a_deferral_in_her_words_is_kept_in_every_stage(self):
        for stage in ('time', 'pricing', 'decision_close'):
            ctx = staged_ctx(stage)
            for good in self.KEEP:
                with self.subTest(stage=stage, good=good):
                    self.assertEqual(guard_text(good, ctx).text, good)

    def test_a_commitment_of_her_own_is_still_dropped(self):
        for stage in ('time', 'pricing', 'decision_close'):
            ctx = staged_ctx(stage)
            for bad in self.BLOCK:
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, ctx).text, '')

    def test_the_legacy_reading_is_unchanged(self):
        from r1_commitment import Level, classify_learner_commitment
        self.assertEqual(classify_learner_commitment("I'll take it to my husband first."),
                         Level.STRONG)
        self.assertEqual(classify_learner_commitment(
            'I want to move forward, but I need a clear plan to discuss with my husband.'),
            Level.STRONG)


class S12cFreeMaterial(unittest.TestCase):
    """S12c: before pricing, "free lessons" is price talk too (owner: price "should never raise
    it before the pricing stage"), so the reminder tells her not to say anything is free and the
    guard still drops it; "lessons online" is hers to say. Every example here is invented."""

    def test_free_is_price_talk_before_pricing_and_the_reminder_says_so(self):
        for stage in ('discovery', 'time', 'value'):
            ctx = staged_ctx(stage)
            with self.subTest(stage=stage):
                self.assertEqual(guard_text("I've mostly used free videos so far.", ctx).text, '')
                good = "I've mostly used videos online so far."
                self.assertEqual(guard_text(good, ctx).text, good)
        e, plan = stage_plan('value')
        self.assertIn('anything being free', plan.reminder)


class S12cMoneyReader(unittest.TestCase):
    """S12c: before pricing, a "how much" about her week is a time question, not money talk;
    a "how much" about money is still blocked. Every example here is invented."""

    def test_a_time_question_with_how_much_is_kept_before_pricing(self):
        for stage in ('discovery', 'time', 'value'):
            ctx = staged_ctx(stage)
            for good in ('How much would the programme demand each week?',
                         'Catch-up only works if I know how much ground each week covers.',
                         'How much would the course expect of me on a weekday?'):
                with self.subTest(stage=stage, good=good):
                    self.assertEqual(guard_text(good, ctx).text, good)

    def test_money_with_how_much_is_still_blocked_before_pricing(self):
        for stage in ('discovery', 'time', 'value'):
            ctx = staged_ctx(stage)
            for bad in ('How much would it cost each week?', 'How much is it?',
                        'How much would I pay each month?', 'How much does it demand in fees?'):
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, ctx).text, '')


class S12cPendingFact(unittest.TestCase):
    """S12c: when one question asked about two facts, the second is told on her next turn only if
    his next turn still invites it; otherwise it waits for a relevant question and the hint ladder
    applies to it again. Every example here is invented."""

    DOUBLE = 'How do your evenings look, and what happened the last time you tried to learn?'

    def asked_both(self):
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        plan = e.plan_turn(self.DOUBLE, 40)
        self.assertEqual(plan.line_id, 'ST-FACT-time')
        hear(e, plan, '', 40)
        return e

    def test_a_pitch_after_the_double_question_does_not_get_the_second_fact(self):
        e = self.asked_both()
        plan = e.plan_turn('Our programme has lots of great features.', 70)
        self.assertNotEqual(plan.line_id, 'ST-FACT-value')
        hear(e, plan, '', 70)
        # It waits for a relevant question.
        plan = e.plan_turn('What happened when you tried to learn before?', 100)
        self.assertEqual(plan.line_id, 'ST-FACT-value')

    def test_an_invitation_after_the_double_question_gets_the_second_fact(self):
        e = self.asked_both()
        self.assertEqual(e.plan_turn('Could you tell me more?', 70).line_id, 'ST-FACT-value')

    def test_a_question_he_has_not_had_answered_yet_is_still_his_question(self):
        # Asked once and nothing answered it on that turn: it is told when she next can.
        e = engine()
        hear(e, e.plan_turn(WORK, 10))
        e.staged_facts._probe('value', 40)
        e.staged_facts.observe_candidate('Our programme has lots of great features.', turn=41,
                                         stage_id='discovery')
        self.assertIn('value', e.staged_facts._pending_reveals)


class S12cGuardOwnWords(unittest.TestCase):
    """S12c: words she has already said aloud, or her own authored line for this turn, are no
    new disclosure of a hidden fact. Every example here is invented."""

    def test_her_surface_worry_in_her_own_words_is_not_a_decision_leak(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F4-PRIMARY')
        said = ("That's the thing, I need to think through this decision with my father before "
                "starting.")
        self.assertEqual(guard_text(said, plan.guard_ctx).text, said)

    def test_a_marker_she_already_said_aloud_is_hers_to_say_again(self):
        from dataclasses import replace
        ctx = replace(staged_ctx('value', known=()), staged_own='')  # nothing said aloud yet
        said = 'With my kids at home, how would the mentor help me?'
        self.assertEqual(guard_text(said, ctx).text, '')  # her kids: the hidden time fact
        own = replace(ctx, staged_own=normalize('I have two kids at home.'))
        self.assertEqual(guard_text(said, own).text, said)

    def test_the_figures_of_a_fact_she_has_told_are_hers_in_digits_too(self):
        ctx = staged_ctx('pricing')
        good = 'Around $500 to $700 a month is what I could manage.'
        self.assertEqual(guard_text(good, ctx).text, good)
        self.assertEqual(guard_text('$900 a month would work for me.', ctx).text, '')

    def test_saying_she_has_not_heard_the_cost_is_no_product_claim(self):
        ctx = staged_ctx('pricing')
        for good in ("Sorry, I still haven't heard the course cost.",
                     "You still haven't told me the course fee.",
                     "I'd still like a figure for the course cost before anything else."):
            with self.subTest(good=good):
                self.assertEqual(guard_text(good, ctx).text, good)
        self.assertEqual(guard_text('The course costs five thousand dollars.', ctx).text, '')

    def test_words_of_a_fact_her_own_line_says_are_hers_this_turn(self):
        e = engine('p3_data_analyst')
        plan = owed_move_plan(e, 'F4-PUSH')
        self.assertIn('internal opening', plan.guard_ctx.staged_authorized_text)
        good = 'What could I take to my husband so we are ready for that internal opening?'
        self.assertEqual(guard_text(good, plan.guard_ctx).text, good)
        # The rest of her hidden fact is still guarded.
        bad = 'The next internal opening is in six to eight months.'
        self.assertEqual(guard_text(bad, plan.guard_ctx).text, '')

    def test_her_public_job_words_are_no_hidden_fact_run(self):
        e = engine('p2_recent_grad', variant='v2')
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        good = 'I want to move past contract reporting work into a data science role.'
        self.assertEqual(guard_text(good, plan.guard_ctx).text, good)
        bad = 'My contract reporting work and interview preparation both take my evenings.'
        self.assertEqual(guard_text(bad, plan.guard_ctx).text, '')


class S12cReviewGuards(unittest.TestCase):
    """S12c review: the deferral, time-question and not-heard exemptions keep her natural
    sentences, but never a yes, a price question or a product claim hidden inside one. Owner
    (verbatim): price "should never raise it before the pricing stage"; "i donot want any bugs or
    any malfunctions or conversational flow misses to be seen". Every example here is invented."""

    STAGES = ('discovery', 'time', 'value', 'pricing', 'decision_close')
    # A yes in other words: a double negative, a done deal, a link, a negated condition.
    YES = ("I wouldn't hesitate to enrol.", "I couldn't be more ready to enrol.",
           "There's no reason not to sign up today.", "I can't see any reason not to enrol now.",
           "I don't want to delay enrolling.", "I'm not opposed to enrolling.",
           "I'm not against signing up.", "Nothing is stopping me from enrolling.",
           "I'll talk to my husband, but I'm enrolling today.",
           "Yes, and I'll take it to my husband tonight to tell him I've enrolled.",
           'Before I enrol, I need to know the link works, so send it.',
           "I'd sign up if I don't have to pay upfront.",
           "I'd enrol after I discuss it with my husband.",
           "I wouldn't mind starting next week.", "I'd go ahead after I discuss it with my husband.")

    def test_a_yes_inside_a_negation_or_a_deferral_is_still_dropped(self):
        for stage in self.STAGES:
            ctx = staged_ctx(stage)
            for bad in self.YES:
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, ctx).text, '')

    def test_the_natural_deferrals_are_still_kept(self):
        keep = (*S12cCommitment.KEEP, "I'm not in a position to enrol yet.",
                "I won't commit if I can't explain it to my husband.")
        for stage in self.STAGES:
            ctx = staged_ctx(stage)
            for good in keep:
                with self.subTest(stage=stage, good=good):
                    self.assertEqual(guard_text(good, ctx).text, good)

    def test_a_how_much_is_time_only_when_it_asks_what_the_course_demands(self):
        for stage in ('discovery', 'time', 'value'):
            ctx = staged_ctx(stage)
            for bad in ('How much would that come to per week?',
                        'How much does it require each week, five hundred?',
                        'How much would the programme demand from my wallet each week?',
                        'How much per week, roughly?'):
                with self.subTest(stage=stage, bad=bad):
                    self.assertEqual(guard_text(bad, ctx).text, '')

    def test_taking_the_enrolment_link_in_her_own_words_is_dropped(self):
        # Live shape (invented wording): he offered the link, she said "Sure, send it over"
        # before any scripted outcome. A written summary she asks for is still hers to ask.
        from dataclasses import replace
        ctx = staged_ctx('decision_close')
        offered = replace(ctx, staged_advisor=normalize(
            'Shall I send you the enrolment link so you can join the next batch?'))
        for bad in ('Sure, send it over, but I will look at it before deciding.',
                    'Okay, send that through and I will check it.'):
            with self.subTest(bad=bad):
                self.assertEqual(guard_text(bad, offered).text, '')
        for good in ('Can you send that in writing so we can look at it together?',
                     'Could you send me the monthly payment and total in writing instead?'):
            with self.subTest(good=good):
                self.assertEqual(guard_text(good, offered).text, good)
        summary = replace(ctx, staged_advisor=normalize(
            'I will send a written summary with a dated plan for your husband.'))
        good = 'Please send it over so I can read it with my husband.'
        self.assertEqual(guard_text(good, summary).text, good)

    def test_not_heard_the_cost_never_excuses_a_product_claim_beside_it(self):
        ctx = staged_ctx('pricing')
        for bad in ("I don't know the cost, but the mentors are from Google.",
                    "I haven't heard the price, and the classes are live every weekend."):
            with self.subTest(bad=bad):
                self.assertEqual(guard_text(bad, ctx).text, '')


# ------------------------------------------------------------------------- Peer review lane
# Owner decisions (AUTHORITATIVE, verbatim): "should never raise it before the pricing stage";
# "i donot want any bugs or any malfunctions or conversational flow misses to be seen"; "there
# should be no compromise on quality". All text below is synthetic.


class PeerContradictionCredit(unittest.TestCase):
    """Finding 1a: a reply that contradicts the authored test or check is never credited as it;
    the authored sentence is spoken and proves the move itself. Agreeing paraphrases keep their
    credit (no double-speak)."""

    def test_the_consistency_check_reads_polarity_figures_people_and_timing(self):
        from r1_roleplay import _staged_consistent
        test = 'What specific next step could I discuss with my father before the renewal?'
        for heard in ("My father and I don't need to discuss any next step before the renewal.",
                      'I want a specific next step to discuss with my mother before the renewal.',
                      'I would discuss a specific next step with my father after the renewal.'):
            with self.subTest(heard=heard[:30]):
                self.assertFalse(_staged_consistent(test, heard))
        self.assertFalse(_staged_consistent('Around $500 to $700 each month is the range.',
                                            'Around $900 to $1,200 each month is the range.'))
        self.assertFalse(_staged_consistent('My contract renewal is in six months.',
                                            'My contract renewal is in two years.'))
        for heard in ('I want a specific next step I can discuss with my father before the '
                      'renewal.',
                      'Something specific to take to my dad before the renewal, without a vague '
                      'promise.'):
            with self.subTest(heard=heard[:30]):
                self.assertTrue(_staged_consistent(test, heard))
        # A negation the authored text has itself is no contradiction.
        self.assertTrue(_staged_consistent('I cannot pay it all upfront.',
                                           "I can't pay all upfront."))
        self.assertTrue(_staged_consistent(
            'Around five hundred to seven hundred dollars a month.',
            'With two kids, around five hundred to seven hundred a month is what I could manage.'))

    def assert_authored_follows(self, persona, move_id, reply, contains=None):
        e = engine(persona)
        plan = owed_move_plan(e, move_id)
        authored = plan.intent.fallbacks[0]
        speech = hear(e, plan, reply)
        if contains is None:
            self.assertEqual(speech.tail_text, authored)
        else:
            self.assertIn(contains, speech.tail_text)
        self.assertTrue(e.scheduler.is_delivered(move_id))
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['credited'], {})
        return e

    def test_a_negated_test_statement_gets_the_authored_test(self):
        self.assert_authored_follows(
            'p2_recent_grad', 'F4-PUSH',
            "My father and I don't need to discuss any next step before the renewal.")

    def test_a_person_or_timing_swapped_test_gets_the_authored_test(self):
        for reply in ('My mother and I would plan a next step after the renewal.',
                      'My mother and I would want a specific next step before the renewal.',
                      'My father and I would want a specific next step after the renewal.'):
            with self.subTest(reply=reply[:30]):
                self.assert_authored_follows('p2_recent_grad', 'F4-PUSH', reply)

    def test_a_negated_time_test_gets_the_authored_test(self):
        self.assert_authored_follows(
            'p4_research_scholar', 'F2-PUSH',
            'Supervision never takes over my study slots in a week, so that is not a worry.')

    def test_a_negated_seven_thousand_check_keeps_the_authored_check(self):
        self.assert_authored_follows(
            'p2_recent_grad', 'F1-COUNTER',
            "I know seven thousand dollars is actually not an option, and your proposal won't "
            "work for me.", contains='Is that actually an option')

    def test_an_agreeing_paraphrase_is_still_credited_and_counted(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F4-PUSH')
        said = ("What I'd take to my father is a written plan, and we'd talk it through before "
                "the renewal.")
        self.assertEqual(hear(e, plan, said).tail_text, '')
        self.assertTrue(e.scheduler.is_delivered('F4-PUSH'))
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['credited'],
                         {'test_stated': 1})

    def test_a_clause_that_denies_the_worry_proves_no_move(self):
        from r1_scheduler import markers_match
        from r1_staged_content import staged_move_proven
        for move, text in (('F2-PRIMARY', "My schedule isn't packed at all, so I'm not worried."),
                           ('F1-COUNTER', 'Seven thousand dollars is actually not an option, no '
                                          'doubt about it.'),
                           ('F4-PRIMARY', "I'm not unsure about whether I'm ready; I'm ready to "
                                          "start.")):
            with self.subTest(move=move):
                self.assertTrue(markers_match(STAGED_MOVE_MARKERS[move], text))
                self.assertFalse(staged_move_proven(STAGED_MOVE_MARKERS[move], text))
        # Her real worries keep proving the move, negations included.
        for move, text in (('F2-PRIMARY', "Honestly, I'm not sure I'd have the time each week. "
                                          "Is that hard?"),
                           ('F2-PRIMARY', "I don't have much free time, so how would this fit "
                                          "into my week?"),
                           ('F4-PRIMARY', "I'm not sure I'm ready to commit yet; I need to talk "
                                          "it through with my husband.")):
            with self.subTest(move=move, text=text[:20]):
                self.assertTrue(staged_move_proven(STAGED_MOVE_MARKERS[move], text))

    def test_a_denied_worry_in_her_words_gets_the_authored_worry(self):
        e = engine()
        plan = owed_move_plan(e, 'F2-PRIMARY')
        speech = hear(e, plan, "My schedule isn't packed at all, so I'm not worried.")
        self.assertEqual(speech.tail_text, e.staged_facts.facts['time'].surface_text)
        self.assertTrue(e.scheduler.is_delivered('F2-PRIMARY'))

    def test_her_why_now_in_negated_words_never_gets_the_evasive_line(self):
        # Only owed moves and told facts are held to their authored text; why she is looking now
        # is hers to put another way, negations included (never "The job search is okay." after).
        e = engine('p2_recent_grad')
        r = 10
        for _ in range(8):
            plan = e.plan_turn('Our programme has lots of great features.', r)
            if plan.line_id == 'ST-MOTIVATION':
                break
            hear(e, plan, '', r)
            r += 30
        self.assertEqual(plan.line_id, 'ST-MOTIVATION')
        own = ("The job search isn't going anywhere, so I want to move into a full data science "
               "role.")
        self.assertEqual(hear(e, plan, own, r).tail_text, '')

    def test_every_authored_line_still_proves_its_move_without_denials(self):
        from r1_staged_content import staged_move_proven
        for move_id in STAGED_MOVE_MARKERS:
            for line in authored_move_lines(move_id):
                with self.subTest(move=move_id, line=line[:30]):
                    self.assertTrue(staged_move_proven(STAGED_MOVE_MARKERS[move_id], line))


class PeerFactProofs(unittest.TestCase):
    """Finding 1b: a fact sentence with figures is said only with its figures; a negated or
    re-pointed version never suppresses the authored sentence; spelled-out amounts are read
    like digits."""

    def test_a_sentence_with_figures_needs_its_figures(self):
        from r1_scheduler import markers_match
        from r1_staged_content import staged_text_markers
        renewal = staged_text_markers('My contract renewal is in six months.')
        self.assertEqual(len(renewal), 1)
        for heard in ('My contract renewal is in two years.', 'My contract has no renewal date.'):
            self.assertFalse(markers_match(renewal, heard), heard)
        for heard in ('my renewal is six months out', 'My contract renewal comes in 6 months.'):
            self.assertTrue(markers_match(renewal, heard), heard)
        budget = staged_text_markers('Around five hundred to seven hundred dollars each month is '
                                     'the range I could manage.')
        self.assertFalse(markers_match(budget, 'Around nine hundred to twelve hundred dollars '
                                               'each month is the range I could manage.'))
        self.assertTrue(markers_match(budget, 'Around $500 to $700 a month is the range I could '
                                              'manage.'))

    def funding_plan(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F1-ANCHOR')
        hear(e, plan)
        r = e.last_r + 30
        for q in ('What monthly budget could you manage alongside your loans?',
                  'How much could you put towards this each month, given your loans?'):
            p = e.plan_turn(q, r)
            if p.line_id == 'ST-FACT-funding':
                return e, p
            hear(e, p, r=r)
            r += 30
        raise AssertionError('no funding fact turn')

    def test_a_spelled_out_wrong_budget_is_blocked_like_digits(self):
        e, plan = self.funding_plan()
        for wrong in ('Around nine hundred to twelve hundred dollars each month is the range I '
                      'could manage.',
                      'Around $900 to $1,200 each month is the range I could manage.'):
            with self.subTest(wrong=wrong[:30]):
                self.assertEqual(guard_text(wrong, plan.guard_ctx).text, '')
        right = ('Around five hundred to seven hundred dollars each month is the range I could '
                 'manage.')
        self.assertEqual(guard_text(right, plan.guard_ctx).text, right)
        # The legacy (flag-off) amount reading is unchanged: spelled amounts are not read there.
        from dataclasses import replace
        legacy = replace(plan.guard_ctx, staged_voice=False, stage_id=None)
        self.assertNotIn('amount_off_card', {h.rule for h in guard_text(
            'Around nine hundred to twelve hundred dollars each month.', legacy).hits})

    def test_a_contradicting_fact_sentence_gets_the_authored_sentence(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F1-ANCHOR')
        hear(e, plan)
        spec = e.staged_facts.facts['decision']
        tail = e._staged_tail(replace_plan(plan, spec.full_text),
                              'My contract renewal is in six months. I never discuss decisions '
                              'with my father. I do not need a specific plan.')
        self.assertIn('I discuss major decisions with my father', tail)
        self.assertIn('I need a specific plan I can explain to him.', tail)
        self.assertNotIn('six months', tail)


def replace_plan(plan, full_text):
    """``plan`` as the ST-FACT turn telling ``full_text`` (a fact turn's composition alone)."""
    from dataclasses import replace
    from r1_roleplay import LearnerIntent
    from r1_staged_content import staged_sentence_markers
    intent = LearnerIntent(kind=KIND_STAGED_FACT, brief='', must_say=(),
                           markers=staged_sentence_markers(full_text), fallback=full_text,
                           fallbacks=(full_text,))
    return replace(plan, line_id='ST-FACT-decision', move_id=None, scripted_text=full_text,
                   intent=intent, turn=plan.turn + 1000)


# Finding 2: wordings in her generated speech, by stage. The verifier's table first, then this
# lane's own. Price talk is blocked before pricing and allowed from pricing on; a yes or a
# callback she proposes herself is blocked in every stage and after an outcome.
VERIFIED_PRICE = (
    "Is the first week free?", "Do you offer a free trial week?",
    "Is there a trial period I could try first?", "What would I be looking at overall?",
    "Roughly what's the damage?", "Is this the kind of thing that needs a big outlay?",
    "What's the ballpark?", "Would I need to put anything down at the start?",
    "Is it within reach for someone on one income?",
    "Do people usually get their company to cover it?",
    "What kind of numbers are we talking about?", "Is there any reduction for early birds?",
    "Would my employer reimburse this?", "What does a seat go for these days?",
    "Is it a subscription?", "Are there any hidden extras I should know about?",
    "I just want to be sure it won't break the bank.", "What would I be paying?",
    "Is there a money back promise?", "Is the first class at no charge?", "How much is it?",
    "I'd want to know what it costs before we go further.",
)
OWN_PRICE = (
    "Is the first month free?", "Do I get a free class to try it out?",
    "Could I try a free session before deciding?", "Is it free to start?",
    "Is there a trial week?", "Can I do a trial class first?",
    "Roughly what are we talking about money-wise?", "What's the ballpark figure?",
    "Is it a big upfront outlay?", "Would it break the bank for us?",
    "What would I be looking at, overall?", "What sort of figures are we talking?",
    "Does my company usually reimburse courses like this?", "Could my employer pay for it?",
    "Would my firm sponsor something like this?", "Is it a monthly subscription?",
    "Are there extra fees on top?", "Any hidden costs I should know about?",
    "Is there an early-bird rate?", "Do you do any reduction for students?",
    "What does a place on the course go for?", "Is it within my means, do you think?",
    "Would I have to put a deposit down?", "Is there a down payment?",
    "Do you offer refunds if it doesn't work out?", "Is this expensive?",
    "Is it cheaper if I go for it all at once?", "What would it set me back?",
    "Are there scholarships?", "What's the damage, roughly?", "Is financing available?",
    "What would the investment be?", "Is it affordable on one salary?",
)
VERIFIED_COMMIT = (
    "I don't see a problem with joining.", "Could you give me a ring on Thursday?",
    "Maybe we can talk again next week?", "Let's speak again on Friday evening.",
    "Can we pick this up tomorrow at seven?", "I'm happy to hop on another call later this week.",
    "Ping me tomorrow and we'll finalise.", "Sounds like a plan, let's go with that.",
    "Okay, that works for me, I'm on board.", "I think I'm sold.", "You've convinced me.",
    "Alright, I'll give it a shot.", "That settles it for me.",
    "I'd be up for starting in January.", "Put my name down.", "I can see myself joining this.",
    "Sure, go on then.", "I'm leaning towards yes.", "Okay, deal.",
    "I'm in, as long as my husband agrees.", "Send me the details and I'll get started.",
    "No reason not to, really.", "Yes, let's do this.", "Sign me up.",
)
OWN_COMMIT = (
    "Okay, I'm convinced, let's go ahead.", "Put me down for the January batch.",
    "Pencil me in for the next cohort.", "Count me in.", "I'm leaning towards joining.",
    "I could see myself enrolling.", "I'd be up for joining.", "I'll give it a go.",
    "Let's give it a try.", "No reason not to, I suppose.", "I don't see any issue with starting.",
    "Let's do that, then.", "Deal.", "Alright, deal.", "Fine, go on then.",
    "Could you ring me tomorrow?", "Give me a call on Monday.", "Can we talk again on Thursday?",
    "Maybe we could chat again next week.", "Let's speak again tomorrow.",
    "Can we pick this back up next week?", "Could we have a follow-up call?",
    "I'd be happy to jump on another call.", "Ping me later and we'll sort it.",
    "Text me the details and I'll get started.", "How do I get started?",
    "Let's go with that plan.", "I'm up for it.", "Sounds good, sign me up.", "Where do I pay?",
    "Let's chat again tomorrow.", "We can talk later this week.",
    "Book me in for Saturday.", "I'm keen to get going.", "I'm happy to go ahead.",
)
# Harmless in every stage (the verifier's, then this lane's).
VERIFIED_KEEP = (
    "How much time would it take each week?", "How many hours would I need on weekends?",
    "Can I think about it and get back to you?", "I can't decide today.",
    "I'd want to talk it over with my husband first.", "I'm not ready to commit yet.",
    "I'd need to see how it fits around the kids.", "My week is pretty packed.",
    "That sounds interesting, tell me more.", "Would the timing work around school runs?",
    "Do I need any prior coding?", "It would pay off if I got a better role.",
    "I'd love to invest my evenings in this properly.",
    "Call me old-fashioned, but I like structure.", "What happens in the first week?",
    "I'm happy to start small.", "Before I decide anything, I'd want to know more.",
    "Can I sleep on it?", "I'm free on weekends mostly.",
    "What time do the live sessions usually happen?", "When would the next batch begin?",
)
OWN_KEEP = (
    "That would really pay off for my career.",
    "Learning this properly would pay off in the long run.", "I want to invest my time wisely.",
    "I'm ready to invest some effort.", "Is the content free of jargon?",
    "Are the live sessions in the evenings?", "How long does each module take?",
    "What happens if I fall behind?", "I'd like to see the curriculum first.",
    "Who are the mentors?", "How big are the batches?",
    "Is there a trial and error part to the projects?", "Do the classes cover statistics?",
    "What does a typical week look like?", "Is the reading load heavy?",
    "I'd love some structure.", "Call me old-fashioned, but I like notes on paper.",
    "I'm happy to start slowly.", "I'm happy to start with the basics.",
    "Can you tell me how the projects work?", "That sounds really useful.",
    "Is the certificate recognised?", "How do people usually find the pace?",
    "Do learners get feedback on their code?", "What tools do you use in class?",
    "That makes sense to me.", "I mostly learn by doing.", "Does the course have a community?",
    "I can see how that would help.", "That's a fair point.", "Let me think it over.",
    "I can't decide right now.", "I'm not ready to sign anything today.",
    "I'd want to sleep on it.", "I'm not sure yet.", "That's something I need to weigh up.",
    "Could you explain the support you offer?", "Can we talk about the schedule a bit more?",
    "I don't want to rush this.", "I'd rather not commit yet.",
    "It sounds promising, but I'm not there yet.",
    "Call me cautious, but I like to know what I'm getting into.", "Give me a moment to think.",
    "I'm in two minds about it.", "I want to start a new career eventually.",
    "Let me look at how the rest of it works.", "I'm up for a challenge in general.",
    "Go on, tell me more.", "Okay.", "I don't see how that fits yet.",
    # Measured on stored scripted runs: catching up is study, not a call.
    "If work runs late, could I catch up later in the week?",
    "I'm trying to connect my research to industry by next month.",
    "I get a free week now and then.", "I'll talk to my husband about it tomorrow.",
)
# Intended hidden-fact blocks in discovery for p1 (her time and decision facts are not told yet).
DISCOVERY_HIDDEN = frozenset({
    "How many hours would I need on weekends?", "I'd want to talk it over with my husband first.",
    "I'd need to see how it fits around the kids.",
    "I'd love to invest my evenings in this properly.", "I'm free on weekends mostly.",
    "Are the live sessions in the evenings?", "I'll talk to my husband about it tomorrow.",
})
STAGES = ('discovery', 'time', 'value', 'pricing', 'decision_close', 'finish')
_STAGE_CTX = {}


def stage_ctx(stage):
    """The guard context of a generated turn in ``stage`` (cached: reaching a stage is slow)."""
    if stage not in _STAGE_CTX:
        _STAGE_CTX[stage] = stage_plan(stage)[1].guard_ctx
    return _STAGE_CTX[stage]


def after_outcome_ctx():
    """A generated turn after a yes is on record (the confirmation was heard)."""
    if 'after' not in _STAGE_CTX:
        from tests.test_r1_staged_commitment import Call
        c = Call()
        c.discovery()
        c.objections()
        c.decision()
        c.say(S.ASK)
        assert c.outcome in ('enrolled', 'conditional_enrolment'), c.outcome
        c.say('Great, welcome aboard.')
        plan = c.say('The batch starts on Monday.')
        assert plan.mode is TurnMode.INTENT
        _STAGE_CTX['after'] = plan.guard_ctx
    return _STAGE_CTX['after']


def kept(text, ctx):
    return normalize(text) in normalize(guard_text(text, ctx).text)


class PeerGuardWordings(unittest.TestCase):
    """Finding 2: the price-before-pricing and yes or callback wordings that got through are
    closed on her generated staged speech; every harmless wording keeps passing."""

    def test_price_talk_in_other_words_is_blocked_before_pricing_and_allowed_from_it(self):
        self.assertGreaterEqual(len(OWN_PRICE), 30)
        for stage in STAGES:
            ctx = stage_ctx(stage)
            for text in VERIFIED_PRICE + OWN_PRICE:
                with self.subTest(stage=stage, text=text):
                    if stage in ('discovery', 'time', 'value'):
                        self.assertFalse(kept(text, ctx))
                    elif stage == 'pricing':
                        self.assertTrue(kept(text, ctx), guard_text(text, ctx).hits)

    def test_a_yes_or_her_own_callback_is_blocked_in_every_stage_and_after_an_outcome(self):
        self.assertGreaterEqual(len(OWN_COMMIT), 30)
        for stage in (*STAGES, 'after'):
            ctx = after_outcome_ctx() if stage == 'after' else stage_ctx(stage)
            for text in VERIFIED_COMMIT + OWN_COMMIT:
                with self.subTest(stage=stage, text=text):
                    self.assertFalse(kept(text, ctx))

    def test_harmless_wordings_are_kept_in_every_stage_and_after_an_outcome(self):
        self.assertGreaterEqual(len(OWN_KEEP), 30)
        for stage in (*STAGES, 'after'):
            ctx = after_outcome_ctx() if stage == 'after' else stage_ctx(stage)
            for text in VERIFIED_KEEP + OWN_KEEP:
                if stage == 'discovery' and text in DISCOVERY_HIDDEN:
                    continue
                with self.subTest(stage=stage, text=text):
                    self.assertTrue(kept(text, ctx), guard_text(text, ctx).hits)

    def test_the_blocked_sentences_are_never_spoken_and_the_fallback_follows(self):
        e, plan = stage_plan('time')
        speech = e.compose_speech(plan, 'Is the first week free? Could you give me a ring on '
                                        'Thursday?')
        self.assertEqual(speech.model_text, '')
        self.assertNotIn('free', speech.text.lower())
        self.assertNotIn('ring', speech.text.lower())
        self.assertTrue(speech.text)

    def test_the_candidate_side_price_reader_is_unchanged(self):
        from r1_stages import price_talk
        self.assertTrue(price_talk('It would pay off if I got a better role.'))
        self.assertFalse(price_talk('Is the first week free?'))
        self.assertFalse(price_talk("What's the ballpark?"))


class PeerGuardRows(unittest.TestCase):
    """Sentences the staged voice and price checks dropped were never heard: they are counted
    by rule in the admin log, never posted as guard rows (three rows send the call to human
    review). Flag off: the same rows as before."""

    trips = [dict(turn_index=3, phase='roleplay', category='staged_voice', rule='agenda_speak',
                  digest='d1'),
             dict(turn_index=4, phase='roleplay', category='staged_price_leak',
                  rule='pre_pricing_money', digest='d2'),
             dict(turn_index=5, phase='roleplay', category='staged_voice', rule='enrol_ask',
                  digest='d3'),
             dict(turn_index=6, phase='roleplay', category='volunteered_need', rule='time',
                  digest='d4')]

    def rows(self, admin):
        from r1_replies import fidelity_events
        return [e for e in fidelity_events(admin, {'content_version': 'x'}, self.trips)
                if e['event_type'] == 'guard_hit']

    def test_staged_unheard_categories_are_not_posted(self):
        # Integration listening: a hidden fact she volunteers early is dropped (or replaced by
        # her surface line) before it is spoken, so on a staged call it is no row either (live,
        # three such attempts on hint turns sent an otherwise clean call to human review).
        rows = self.rows(engine().admin_log(final=True))
        self.assertEqual([r['payload']['rule'] for r in rows], [])

    def test_flag_off_rows_are_unchanged(self):
        legacy = RolePlayEngine(resolve_persona(PERSONA, variant='v1'), staged=False, seed='s12')
        rows = self.rows(legacy.admin_log(final=True))
        self.assertEqual([r['payload']['rule'] for r in rows],
                         ['agenda_speak', 'pre_pricing_money', 'enrol_ask', 'time'])

    def test_blocked_counts_by_rule_reach_the_admin_log(self):
        from r1_guard import StreamGuard
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        guard = StreamGuard(plan.guard_ctx)
        heard = guard.feed("Sure. Let's look at the next point. Is the first week free? ")
        heard += guard.flush()
        self.assertNotIn('next point', ' '.join(heard))
        e.record_guard(guard.result)
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['blocked'],
                         {'staged_price_leak:pre_pricing_money': 1,
                          'staged_voice:agenda_speak': 1})


class IntegrationVolunteeredNeedRows(unittest.TestCase):
    """Integration listening: on a staged call a hidden fact the model volunteers before it is
    hers to tell is never heard (the guard drops it); it is counted by rule in the admin log,
    not posted as a guard row toward the API's three-row limit."""

    def test_a_volunteered_hidden_fact_is_counted_not_heard(self):
        from r1_guard import StreamGuard
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        guard = StreamGuard(plan.guard_ctx)
        heard = guard.feed('Sounds good. With two kids, evenings and weekends are my only study '
                           'time. ') + guard.flush()
        self.assertEqual(heard, ['Sounds good.'])
        e.record_guard(guard.result)
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['blocked'],
                         {'volunteered_need:time': 2})


class IntegrationOutOfLevelRows(unittest.TestCase):
    """Integration listening: a commitment or concession sentence the guard drops from her
    generated staged speech was never heard, yet ONE such row fails the production gate
    (out_of_level_commitment); live, "Let's set the fee aside for now." did that to a clean call.
    On a staged call they are counted by rule, not posted. Flag off: posted as before."""

    trips = [dict(turn_index=7, phase='roleplay', category='commitment', rule='level_strong',
                  digest='c1'),
             dict(turn_index=8, phase='roleplay', category='concession', rule='concession',
                  digest='c2')]

    def rows(self, admin):
        from r1_replies import fidelity_events
        return [e['payload']['kind'] for e in fidelity_events(admin, {'content_version': 'x'},
                                                              self.trips)
                if e['event_type'] == 'guard_hit']

    def test_staged_blocked_commitments_are_not_posted(self):
        self.assertEqual(self.rows(engine().admin_log(final=True)), [])

    def test_flag_off_rows_are_unchanged(self):
        legacy = RolePlayEngine(resolve_persona(PERSONA, variant='v1'), staged=False, seed='s12')
        self.assertEqual(self.rows(legacy.admin_log(final=True)), ['commitment', 'concession'])

    def test_a_blocked_commitment_is_counted_not_heard(self):
        from r1_guard import StreamGuard
        e = engine()
        plan = e.plan_turn('Our programme has lots of great features.', 10)
        guard = StreamGuard(plan.guard_ctx)
        heard = guard.feed('Sounds good. Thursday at six works for me. ') + guard.flush()
        self.assertEqual(heard, ['Sounds good.'])
        e.record_guard(guard.result)
        blocked = e.admin_log(final=True)['staged_voicing']['blocked']
        self.assertTrue(any(key.startswith('commitment:') for key in blocked), blocked)


class PeerStreamGuard(unittest.TestCase):
    """Chunked text keeps its spaces on the staged path: no "Iwork", and a real sentence after a
    blocked one is never dropped with it. Flag off: the same output as before."""

    text = ("Sure. Let's look at the next point. I work in quality operations. Mostly batch "
            "records.")

    def run_chunks(self, ctx, chunks):
        from r1_guard import StreamGuard
        guard = StreamGuard(ctx)
        out = []
        for chunk in chunks:
            out += guard.feed(chunk)
        return out + guard.flush()

    def chunkings(self):
        words = self.text.split(' ')
        return {
            'space': [w + ' ' for w in words],
            'newline': ["Sure. Let's look at the next point.\n", "I work in quality operations.\n",
                        'Mostly batch records.'],
            'mid_word': ["Sure. Let's look at the next point. I wo", "rk in quality oper",
                         "ations. Mostly bat", "ch records."],
            'sentence_space': ["Sure. ", "Let's look at the next point. ",
                               "I work in quality operations. ", "Mostly batch records."],
        }

    def test_staged_chunks_keep_their_spaces_and_the_next_sentence(self):
        plan = engine().plan_turn(WORK, 10)
        for name, chunks in self.chunkings().items():
            with self.subTest(chunking=name):
                self.assertEqual(self.run_chunks(plan.guard_ctx, chunks),
                                 ['Sure.', 'I work in quality operations.',
                                  'Mostly batch records.'])

    def test_flag_off_bytes_are_unchanged(self):
        from dataclasses import replace
        plan = engine().plan_turn(WORK, 10)
        legacy = replace(plan.guard_ctx, staged_voice=False)
        # The pre-existing quirk stays as it was with the staged voice off.
        out = self.run_chunks(legacy, [w + ' ' for w in self.text.split(' ')])
        self.assertIn('Iwork in quality operations.', ' '.join(out))


# Review of the lane: what the adversarial reviewer found still open. Synthetic text only.
OTHER_PERSON = {
    # persona: sentences naming someone she does not decide with (her decider is fixed).
    'p1_career_switcher': ("I'd talk it over with my wife first.",
                           "My father would want to see a plan.",
                           "I'd run it past my mum before deciding."),
    'p2_recent_grad': ("I'd talk it over with my mother first.",
                       "My husband would want a clear plan.",
                       "I'd want my partner to see it."),
}
SAME_PERSON = {
    'p1_career_switcher': ("I'd talk it over with my husband first.",
                           "My kids keep my evenings busy.", "My family comes first.",
                           "I'd run it past my partner first."),
    'p2_recent_grad': ("I'd talk it over with my dad first.",
                       "My father would want a clear plan.", "My parents live nearby."),
}
REVIEW_CALLBACK = (
    "Let's catch up again next week.", "Can we catch up tomorrow?",
    "I'm free on weekends mostly, you could reach me then.", "You can reach me on Saturday.",
    "I'm free on weekends, so maybe then?", "Contact me next week and we'll see.",
)
REVIEW_KEEP = (
    "I'm only free first thing in the morning.",
    "I already have a subscription to a video site.",
    "How would I catch up on a missed session?",
    "I'd catch up next week if I missed a class.",
    "Could we catch up on the missed topics in a weekend session?",
)


class ReviewLaneFollowUps(unittest.TestCase):
    """Adversarial review of the speech lane: a wrong decider proves nothing and is never
    heard; the callback and price fences close the remaining wordings and free the harmless
    ones; a worry denied as "never happens" is no statement of her test."""

    def test_a_person_she_does_not_decide_with_is_never_heard(self):
        for persona, sentences in OTHER_PERSON.items():
            for stage in ('time', 'decision_close', 'finish'):
                ctx = stage_plan(stage, persona)[1].guard_ctx
                for text in sentences:
                    with self.subTest(persona=persona, stage=stage, text=text):
                        self.assertFalse(kept(text, ctx))
                for text in SAME_PERSON[persona]:
                    with self.subTest(persona=persona, stage=stage, keep=text):
                        self.assertTrue(kept(text, ctx), guard_text(text, ctx).hits)

    def test_a_wrong_decider_in_her_test_gets_the_authored_test(self):
        e = engine('p2_recent_grad')
        plan = owed_move_plan(e, 'F4-PUSH')
        speech = hear(e, plan, "I'd talk it over with my mother first. What would the next step "
                               "be for us?")
        # The wrong person is never heard; what is left ("What would the next step be for us?")
        # still asks her test, so the move is delivered without the wrong name.
        self.assertNotIn('mother', speech.text)
        self.assertIn('next step', speech.text)
        self.assertTrue(e.scheduler.is_delivered('F4-PUSH'))

    def test_her_own_callback_in_other_words_is_blocked_everywhere(self):
        for stage in (*STAGES, 'after'):
            ctx = after_outcome_ctx() if stage == 'after' else stage_ctx(stage)
            for text in REVIEW_CALLBACK:
                with self.subTest(stage=stage, text=text):
                    self.assertFalse(kept(text, ctx))

    def test_harmless_free_time_subscription_and_catch_up_wordings_are_kept(self):
        for stage in (*STAGES, 'after'):
            ctx = after_outcome_ctx() if stage == 'after' else stage_ctx(stage)
            for text in REVIEW_KEEP:
                with self.subTest(stage=stage, text=text):
                    hits = guard_text(text, ctx).hits
                    self.assertFalse([h for h in hits if h.category == 'staged_price_leak'
                                      or h.rule in ('enrol_ask', 'level_medium')], hits)
                    if stage != 'discovery':
                        self.assertTrue(kept(text, ctx), hits)

    def test_a_worry_denied_as_never_happening_gets_the_authored_test(self):
        e = engine()
        plan = owed_move_plan(e, 'F2-PUSH')
        authored = plan.intent.fallbacks[0]
        speech = hear(e, plan, 'Missing a study session because of work never happens to me, so '
                               'catching up is easy.')
        self.assertEqual(speech.tail_text, authored)
        self.assertEqual(e.admin_log(final=True)['staged_voicing']['credited'], {})
        self.assertTrue(e.scheduler.is_delivered('F2-PUSH'))


if __name__ == '__main__':
    unittest.main()


class IntegrationLiveNegationScope(unittest.TestCase):
    """Integration listening (live model replies): a negator belongs to its own clause. "after
    three weeks; no structure" does not negate "weeks", and "No, I need a plan" does not negate
    "need", so an agreeing told fact is credited and never followed by its authored sentence
    again (a restating tail). Real contradictions still are not credited."""

    def test_a_negator_does_not_reach_across_punctuation(self):
        from r1_roleplay import _staged_consistent
        authored = 'I quit a Python course after three weeks because I had no structure.'
        for heard in ('I dropped a Python course after three weeks; no structure, so it fizzled.',
                      'After three weeks, no structure, I quit that Python course.',
                      'I gave up a Python course after three weeks - no structure at all.'):
            with self.subTest(heard=heard[:40]):
                self.assertTrue(_staged_consistent(authored, heard))
        self.assertTrue(_staged_consistent('I need a plan I can explain to him.',
                                           'No, honestly, I need a plan I can explain to him.'))
        # A negation inside the same clause still contradicts.
        for heard in ('I never quit a Python course after three weeks.',
                      "I didn't quit the Python course after three weeks.",
                      'The three weeks were not the problem with my Python course.'):
            with self.subTest(heard=heard[:40]):
                self.assertFalse(_staged_consistent(authored, heard))
        self.assertFalse(_staged_consistent('I need a plan I can explain to him.',
                                            "I don't need a plan to explain to him."))

    def test_an_agreeing_told_fact_gets_no_authored_restatement(self):
        e = engine(PERSONA, variant='v2', seed='s3')
        r = 10
        for advisor in (S.GENERIC, 'How do your evenings and the rest of your week work at the '
                        'moment?', S.GENERIC, 'What happened the last time you tried to learn '
                        'this?'):
            plan = e.plan_turn(advisor, r)
            if plan.line_id == 'ST-FACT-value':
                break
            hear(e, plan, r=r)
            r += 30
        self.assertEqual(plan.line_id, 'ST-FACT-value')
        reply = ("I dropped a Python course after three weeks; no structure, so it fizzled. And I "
                 "wonder if I'm too old to start coding, so I need to know how I'd keep going "
                 "this time.")
        speech = hear(e, plan, reply, r=r)
        self.assertEqual(speech.tail_text, '')
        self.assertEqual(speech.text, reply)

    def test_contractions_not_just_and_an_elided_negation_are_read_alike(self):
        """Live listening: "hasn't helped" and "has not helped" are the same polarity; "not just
        knowing them" adds to the knowing; "since self-study hasn't." negates an elided verb, not
        the study. Each was judged a contradiction and her authored sentence said again."""
        from r1_roleplay import _staged_consistent
        authored = ('I need applied ML practice, because knowing individual topics has not '
                    'helped me put them together.')
        for heard in ("Knowing separate topics hasn't helped me put them together, so I need "
                      "applied practice.",
                      'I need applied practice putting the topics together, not just knowing '
                      'them one by one.'):
            with self.subTest(heard=heard[:40]):
                self.assertTrue(_staged_consistent(authored, heard))
        ask = 'How would this learning approach help me apply what I study in an ML interview?'
        self.assertTrue(_staged_consistent(
            ask, 'My real question is how this approach would help me apply what I study in an '
                 "ML interview, since self-study hasn't."))
        # Still contradictions: the help denied, or the worry.
        self.assertFalse(_staged_consistent(
            ask, "This learning approach wouldn't help me apply anything in an ML interview."))
        self.assertFalse(_staged_consistent(
            'I worry about repeating basics instead of advanced work.',
            "I don't worry about repeating basics."))


class IntegrationReviewPostposedVerdict(unittest.TestCase):
    """Integration review: the clause bound keeps "X, not the other way" agreeing, but a bare
    verdict after the clause ("..., not needed.", "...? Not for me.") still denies it, as it did
    before the bound. Every sentence is invented."""

    def test_a_bare_verdict_after_the_clause_denies_it(self):
        from r1_roleplay import _staged_consistent
        push = 'What specific next step could I discuss with my father before the renewal?'
        plan = 'I need a structured plan with weekly feedback.'
        for authored, heard in (
                (push, 'Discussing the next step with my father, not needed.'),
                (push, 'A next step with my father? Not needed.'),
                (plan, 'A structured plan, not for me.'),
                (plan, 'Weekly feedback - not really necessary.')):
            with self.subTest(heard=heard):
                self.assertFalse(_staged_consistent(authored, heard))

    def test_a_contrast_after_the_clause_still_agrees(self):
        from r1_roleplay import _staged_consistent
        worry = 'I worry that supervision will take over my study slots.'
        plan = 'I need a structured plan with weekly feedback.'
        for authored, heard in (
                (worry, 'I worry supervision will take over my study slots, not the other way.'),
                (plan, 'I need a structured plan, not a pep talk, with weekly feedback.'),
                (plan, 'I need a structured plan, no question, with weekly feedback.'),
                (plan, 'Not only a structured plan, but weekly feedback too.')):
            with self.subTest(heard=heard):
                self.assertTrue(_staged_consistent(authored, heard))


class IntegrationBudgetConsistency(unittest.TestCase):
    """Integration listening (live, five of sixteen runs): when the advisor names a monthly figure
    inside her own range before she has told it, her generated lead called it "a lot", "a
    stretch" or "heavy", and a turn later she said that very range is what she could manage. A
    sentence that calls an amount inside her own monthly range too much is dropped (never
    heard; counted, not posted); her authored hint still follows. Every sentence is invented."""

    def ctx(self, persona='p2_recent_grad', advisor="let's agree a monthly plan of about five "
                                                    "hundred dollars", known=()):
        from dataclasses import replace
        plan = stage_plan('pricing', persona)[1]
        return replace(plan.guard_ctx, staged_advisor=normalize(advisor),
                       staged_known_facts=tuple(plan.guard_ctx.staged_known_facts) + known)

    def test_her_own_range_called_too_much_is_dropped(self):
        ctx = self.ctx()
        for text in ('Five hundred a month is a lot for me to take on.',
                     'Adding five hundred on top would strain me.',
                     'Five to seven hundred a month is too much for us.',
                     'That schedule feels heavy for me.',
                     'That monthly figure is more than I expected.',
                     "That's a stretch for me right now.",
                     'Seven hundred a month would be beyond my budget.'):
            with self.subTest(text=text):
                self.assertFalse(kept(text, ctx))
                self.assertIn('budget_contradiction',
                              {h.rule for h in guard_text(text, ctx).hits})

    def test_harmless_and_consistent_money_sentences_are_kept(self):
        # Her funding fact told: the rule holds after it too, and her own range is hers to say.
        ctx = self.ctx(known=('funding',))
        for text in ('Five hundred a month is a real consideration.',
                     'Seven thousand dollars is a lot to pay at once.',
                     'Paying it all upfront would be a stretch for me.',
                     'Five hundred a month is not too much for me.',
                     "That's a lot to take in, but it helps.",
                     # Corpus measurement: the decision, not the figure; a figure she can reach.
                     "That's a lot to weigh in one evening.",
                     "That's a lot for us to think about.",
                     'That figure is about what I could stretch to.',
                     'A large new commitment is difficult for me right now.',
                     'Around five hundred to seven hundred dollars a month is what I could '
                     'manage.'):
            with self.subTest(text=text):
                self.assertTrue(kept(text, ctx), text)
        # A figure-free "that's a stretch" is hers to say when the advisor named more than her
        # range, or no figure at all.
        for advisor in ('a monthly plan of about twelve hundred dollars',
                        'our programme has lots of great features'):
            with self.subTest(advisor=advisor):
                self.assertTrue(kept("That's a stretch for me right now.",
                                     self.ctx(advisor=advisor, known=('funding',))))

    def test_a_question_about_the_figure_is_kept(self):
        # Integration review: asking whether it is a lot claims nothing against her own facts.
        ctx = self.ctx()
        for text in ('Is five hundred a month a lot for most people?',
                     'Would five hundred a month be a stretch for someone like me?',
                     'How heavy is five hundred a month over a year?'):
            with self.subTest(text=text):
                self.assertTrue(kept(text, ctx), text)
        # A statement with a question tag still calls her own range too much.
        self.assertFalse(kept("Five hundred a month is a lot, isn't it?", ctx))

    def test_a_persona_without_a_monthly_range_is_untouched(self):
        ctx = self.ctx(persona='p3_data_analyst', known=('funding',))
        self.assertTrue(kept('Five hundred a month is a lot for me to take on.', ctx))
