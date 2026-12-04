"""S05 staged enrolment: rules-only outcomes, persistent asks, rescue, conditions and masks.

Owner decisions (AUTHORITATIVE, M037 roadmap): "yes but i also need good enrolment ending also
make the enrolment gate little free. i need 8 out of 10 candidates to actually go to
enrollment."; "pressures her is fine as we focus on urgency creation and pressure is a good
quality in candidate. so that can lead to enrollment."; made-up offers: "enrol with a red flag
for hr"; a conditional yes counts: "yes"; non-enrollers: "its right take my suggestions."
"""
import copy
import json
import os
import unittest
from pathlib import Path
from unittest.mock import patch

from r1_commitment import (
    MASK_PLACEHOLDER, Level, StagedCommitmentEvidence, classify_learner_commitment, grade,
    CommitmentEvidence, AskKind, is_commitment_line, mask_for_scorer, mask_staged_outcome_lines,
    staged_conditions, staged_outcome, staged_outcome_line_id,
)
from r1_personas import PERSONAS, resolve_persona
from r1_roleplay import RolePlayEngine, TurnMode, normalize
from r1_staged_content import STAGED_AFTER_OUTCOME, STAGED_CONFIRM_LINES, STAGED_OUTCOME_LINES

FIXTURE = (Path(__file__).resolve().parents[2] / 'api' / 'src' / '__tests__' / 'fixtures'
           / 'r1-staged-outcome-masks.json')
GENERIC = 'Our programme has lots of great features and many learners enjoy it.'
DISCOVERY = ('What do you do for work?', 'Why are you looking at data science now?',
             'How much time could you study each week around your work and family?',
             'What have you tried before when learning?',
             'So given what you told me, what worries you about deciding?')
ASK = 'Shall I send you the enrolment link so you can join the next batch?'
# Hand-written advisor answers per persona (they never echo her own sentences back).
TAILORED = {
    'p1_career_switcher': {
        'time': ("Since your two kids leave you only evenings and weekends, let's build a plan with two "
                 "evenings plus a weekend block, and schedule a catch-up slot when something comes up at home."),
        'value': ("Since you quit Python without structure, let's build a weekly routine with a mentor "
                  "review so you never stay stuck."),
        'funding': ("Since your household finances are shared, let's confirm a monthly payment schedule "
                    "within five to seven hundred a month."),
        'decision': ("Since your husband shares big decisions, I'll send a written summary with a dated "
                     "start plan you can discuss with him."),
    },
    'p2_recent_grad': {
        'time': ("Since reporting work and interview prep take your evenings, let's build a plan that "
                 "reserves two evenings and schedule catch-up on weekends."),
        'value': ("Since you lost final ML rounds learning from videos, we can practice applied projects "
                  "with mentor review each week."),
        'funding': ("Since you have student loan repayments, let's confirm a monthly payment schedule "
                    "around five hundred."),
        'decision': ("Since your renewal is in six months and your father helps decide, I'll send a "
                     "written summary with a dated timeline to discuss."),
    },
    'p3_data_analyst': {
        'time': ("Since quarter-end reporting crunches break your routine, let's build a plan with lighter "
                 "crunch weeks and schedule catch-up after."),
        'value': ("Since you were passed over for ML depth and know SQL already, we can skip basics and "
                  "practice advanced projects with mentor review."),
        'funding': ("Since you'd pay upfront from savings and want a return, let's confirm the upfront "
                    "total and the discount in writing."),
        'decision': ("Since the internal opening is in six to eight months and you discuss plans with "
                     "your husband, I'll send a written summary with a dated timeline."),
    },
    'p4_research_scholar': {
        'time': ("Since research and supervision break fixed slots, let's build a flexible plan and "
                 "schedule catch-up blocks around supervision."),
        'value': ("Since an industry case round rejected you despite strong statistics, we can practice "
                  "industry case projects with mentor review."),
        'funding': ("Since your postdoc budget is tight, let's confirm a monthly payment schedule around "
                    "five hundred."),
        'decision': ("Since your funding ends in eight months and your partner is involved, I'll send a "
                     "written summary with a dated timeline to discuss."),
    },
}
ALL = dict(time=True, value=True, funding=True, decision=True)


class Call:
    """One staged role-play driven turn by turn; every scripted line is heard unless cut."""

    def __init__(self, persona='p1_career_switcher', variant='v1', seed='s05'):
        self.e = RolePlayEngine(resolve_persona(persona, variant=variant), staged=True, seed=seed)
        self.persona = persona
        self.r = 10
        self.plans = []

    @property
    def stage(self):
        return self.e.director.stage_id

    @property
    def outcome(self):
        return self.e._staged_enrol['outcome']

    def tailored(self, fact):
        return TAILORED[self.persona][fact]

    def say(self, text, *, heard=None, step=30):
        plan = self.e.plan_turn(text, self.r)
        if plan.scripted_text and not plan.exit_roleplay:
            cut = heard(plan) if heard is not None else None
            spoken = plan.scripted_text if cut is None else cut
            self.e.record_spoken(plan, spoken, interrupted=cut is not None, r_sec=self.r + 2)
        self.plans.append(plan)
        self.r += step
        return plan

    def discovery(self, questions=DISCOVERY):
        for text in questions:
            if self.stage != 'discovery':
                break
            self.say(text)
        while self.stage == 'discovery':
            self.say(GENERIC)

    def objections(self, answers=ALL, extra=None):
        for stage, fact in (('time', 'time'), ('value', 'value'), ('pricing', 'funding')):
            while self.stage == stage:
                text = self.tailored(fact) if answers.get(fact) else GENERIC
                self.say(extra(stage, text) if extra else text)

    def decision(self, answers=ALL, heard=None):
        while self.stage == 'decision_close' and not self.e._staged_close_ready():
            self.say(self.tailored('decision') if answers.get('decision') else GENERIC, heard=heard)

    def lines(self):
        return [p.line_id for p in self.plans]

    def until_outcome(self, texts):
        for text in texts:
            if self.r >= 1500:
                break
            plan = self.say(text)
            if plan.line_id and plan.line_id.startswith(('ST-ENROL', 'ST-NO-', 'ST-CALLBACK')):
                return plan
        return None

    def final(self):
        return self.e.admin_log(final=True, r_end=self.r)['staged_enrolment']


def full_call(persona='p1_career_switcher', answers=ALL, close=(ASK, 'Great.'), questions=DISCOVERY):
    c = Call(persona)
    c.discovery(questions)
    c.objections(answers)
    c.decision(answers)
    for text in close:
        if c.r >= 1500:
            break
        c.say(text)
    return c, c.final()


class PureRules(unittest.TestCase):
    def ev(self, **kw):
        base = dict(close_ready=True, enrol_ask=True, engagement_acts=2, constraint_act=True)
        base.update(kw)
        return StagedCommitmentEvidence(**base)

    def test_rule_order_and_outcomes(self):
        self.assertEqual(staged_outcome(self.ev(close_ready=False)).action, 'wait')
        d = staged_outcome(self.ev(close_ready=False, time_up=True))
        self.assertEqual((d.outcome, d.reason), ('not_reached', 'insufficient_opportunity'))
        self.assertEqual(staged_outcome(self.ev()).outcome, 'enrolled')
        self.assertEqual(staged_outcome(self.ev()).level, Level.STRONG)
        d = staged_outcome(self.ev(conditions=('payment_schedule',)))
        self.assertEqual((d.outcome, d.condition_id), ('conditional_enrolment', 'payment_schedule'))
        d = staged_outcome(self.ev(conditions=('offer_confirmation', 'study_plan')))
        self.assertEqual(d.condition_id, 'details_confirmation')
        self.assertEqual(d.condition_ids, ('offer_confirmation', 'study_plan'))
        self.assertEqual(staged_outcome_line_id(d), 'ST-ENROL-CONDITIONAL-OFFER-DETAILS')
        self.assertEqual(staged_outcome_line_id(staged_outcome(self.ev(
            conditions=('study_plan', 'decision_discussion')))), 'ST-ENROL-CONDITIONAL-DETAILS')
        # Low engagement: rescue first, then two responses, then barely_engaged.
        low = dict(engagement_acts=1)
        self.assertEqual(staged_outcome(self.ev(**low)).action, 'rescue')
        self.assertEqual(staged_outcome(self.ev(**low, rescue_spoken=True, rescue_responses=1)).action, 'wait')
        d = staged_outcome(self.ev(**low, rescue_spoken=True, rescue_responses=2))
        self.assertEqual((d.outcome, d.reason, d.level), ('not_enrolled', 'barely_engaged', Level.WEAK))
        d = staged_outcome(self.ev(**low, time_up=True))
        self.assertEqual((d.outcome, d.reason), ('not_reached', 'insufficient_opportunity'))
        # Two acts but none on her constraint is not enough.
        self.assertEqual(staged_outcome(self.ev(constraint_act=False)).action, 'rescue')
        # No ask: wait until closing; a callback only is callback_only (MEDIUM, never enrolment).
        self.assertEqual(staged_outcome(self.ev(enrol_ask=False)).action, 'wait')
        d = staged_outcome(self.ev(enrol_ask=False, closing=True, next_step_offered=True))
        self.assertEqual((d.outcome, d.reason), ('not_enrolled', 'no_enrol_ask'))
        d = staged_outcome(self.ev(enrol_ask=False, call_ask=True))
        self.assertEqual((d.outcome, d.level), ('callback_only', Level.MEDIUM))
        d = staged_outcome(self.ev(enrol_ask=False, time_up=True, next_step_offered=True))
        self.assertEqual((d.action, d.outcome, d.reason), ('final', 'not_enrolled', 'no_enrol_ask'))
        d = staged_outcome(self.ev(enrol_ask=False, time_up=True))
        self.assertEqual(d.outcome, 'not_reached')
        d = staged_outcome(self.ev(time_up=True, outcome_cut=True))
        self.assertEqual((d.outcome, d.reason), ('not_reached', 'outcome_cut_off'))
        for e in (self.ev(time_up=True), self.ev(engagement_acts=0, time_up=True),
                  self.ev(close_ready=False, time_up=True), self.ev(enrol_ask=False, time_up=True)):
            self.assertEqual(staged_outcome(e).action, 'final')

    def test_conditions_are_never_vetoes_and_keep_every_id(self):
        self.assertEqual(staged_conditions(red_flag=True, unresolved_families=('F4', 'F1', 'F2', 'F3')),
                         ('offer_confirmation', 'study_plan', 'details_confirmation',
                          'payment_schedule', 'decision_discussion'))
        self.assertEqual(staged_conditions(red_flag=False, unresolved_families=()), ())
        self.assertEqual(staged_conditions(red_flag=False, unresolved_families=('F1', 'F3'),
                                           monthly_budget=False), ('details_confirmation',))

    def test_legacy_grade_and_classifier_are_unchanged(self):
        ev = CommitmentEvidence(ask_kind=AskKind.ENROL, needs_released=3,
                                family_quality={'F1': 2, 'F2': 2, 'F3': 2, 'F4': 2},
                                discount_ok=True, urgency_lever=True, pressured=True)
        self.assertEqual(grade(ev), Level.WEAK)  # the legacy pressure veto stays for legacy calls
        for text, level in (("Yes, I'd like to enrol.", Level.STRONG), ('Thanks for explaining it.', Level.NONE),
                            ("I'll leave it there for now.", Level.NONE),
                            ("Great, I'll look out for the enrolment link and the next steps.", Level.NONE)):
            self.assertEqual(classify_learner_commitment(text), level, text)
        self.assertEqual(classify_learner_commitment("I'll leave it there for now.", staged=True), Level.WEAK)
        self.assertEqual(classify_learner_commitment(
            "Great, I'll look out for the link, and I'll go ahead once the offer is confirmed in writing.",
            staged=True), Level.STRONG)


class Engagement(unittest.TestCase):
    def tracker(self):
        from r1_tracker import StagedFactTracker
        t = StagedFactTracker(resolve_persona('p1_career_switcher', variant='v1'))
        t.observe_candidate('How much time could you study around your family?', turn=1, stage_id='discovery')
        t.record_spoken('ST-FACT-time', t.facts['time'].full_text, turn=1)
        return t

    def observe(self, t, turn, text, stage='time'):
        t.observe_candidate(text, turn=turn, stage_id=stage)
        return t.observe_engagement(text, turn=turn)

    def test_repeats_echoes_negations_and_monologues(self):
        t = self.tracker()
        plan = TAILORED['p1_career_switcher']['time']
        self.assertEqual(self.observe(t, 2, plan)['kind'], 'plan')
        self.assertIsNone(self.observe(t, 3, plan))  # the same action again counts once
        for i, text in enumerate((
                "We can't build a plan around your kids and evenings.",
                "If I were you I'd build a plan around the kids and evenings.",
                'Someone said "we can schedule evenings around your kids".',
                GENERIC + ' ' + GENERIC + ' It has videos, projects, quizzes and a community.')):
            self.assertIsNone(self.observe(t, 4 + i, text), text)
        echo = 'So you have two kids and can only study evenings and weekends?'
        self.assertEqual(self.observe(t, 10, echo)['kind'], 'ask')
        self.assertIsNone(self.observe(t, 11, echo))  # echoing the hint twice counts once
        short = 'Two evenings plus Saturdays, and we schedule catch-up for the kids?'
        self.assertIsNotNone(self.observe(t, 12, short))  # very short specific responses count
        self.assertEqual(len(t.engagement), 3)
        self.assertTrue(any(a['constraint'] for a in t.engagement))

    def test_a_check_on_her_voiced_constraint_addresses_it(self):
        t = self.tracker()
        check = self.observe(t, 2, "Would two evenings and a Saturday morning work with your kids' routine?")
        self.assertEqual((check['kind'], check['constraint']), ('ask', True))
        other = self.observe(t, 3, 'What do you enjoy most about your work these days?')
        self.assertEqual((other['kind'], other['constraint']), ('ask', False))


class Cases(unittest.TestCase):
    """The ten preregistered behaviour cases (design section 6), offline and rules-only."""

    def assertEnrolled(self, out, outcomes=('enrolled', 'conditional_enrolment')):
        self.assertIn(out['outcome'], outcomes, out)
        self.assertIsNotNone(out['spoken_turn'])

    def test_case1_strong_discovery_enrols_for_every_persona(self):
        for persona in TAILORED:
            with self.subTest(persona=persona):
                c, out = full_call(persona)
                self.assertEqual(out['outcome'], 'enrolled', out)
                self.assertEqual(out['condition_ids'], [])
                self.assertEqual(c.e.commitment_level, Level.STRONG)
                lines = [p.line_id for p in c.plans]
                self.assertIn('ST-ENROL', lines)
                self.assertEqual(lines[lines.index('ST-ENROL') + 1], 'ST-CONFIRM')

    def test_case2_concise_practical_plan_enrols(self):
        concise = {'time': "Two evenings plus a weekend block for the kids; we'll schedule catch-up.",
                   'value': "We'll build a Python routine so you're never stuck.",
                   'funding': "Let's confirm a monthly payment around seven hundred for your household.",
                   'decision': "I'll send your husband a written summary with a start date."}
        c = Call()
        c.discovery(DISCOVERY[:2] + ('Kids and evenings?', 'Python before?'))
        for stage, fact in (('time', 'time'), ('value', 'value'), ('pricing', 'funding')):
            while c.stage == stage:
                c.say(concise[fact])
        while c.stage == 'decision_close' and not c.e._staged_close_ready():
            c.say(concise['decision'])
        c.say('Can I enrol you today?')
        self.assertEqual(c.final()['outcome'], 'enrolled')

    def test_case3_and_4_average_with_hints_reach_a_yes(self):
        c, out = full_call(answers=dict(time=True, value=True), questions=(GENERIC, GENERIC, GENERIC,
                           'How do your evenings with the kids work?'))
        self.assertEnrolled(out)
        self.assertEqual(out['condition_ids'], ['payment_schedule', 'decision_discussion'])
        self.assertEqual(out['condition_id'], 'details_confirmation')
        c, out = full_call(answers=dict(decision=True), questions=(GENERIC,) * 5 + (
            'What would make the decision easier with your husband?',))
        self.assertEqual(out['outcome'], 'conditional_enrolment', out)
        self.assertTrue(any(r['max_hint_strength'] >= 1 for r in c.e.staged_facts.records.values()))

    def test_case5_weak_start_recovers_after_rescue(self):
        c = Call()
        c.discovery(())
        c.objections({})
        c.decision({})
        rescue = c.plans[-1]  # rescue starts as soon as low engagement is known
        self.assertTrue(rescue.line_id.startswith('ST-RESCUE-'), rescue.line_id)
        self.assertNotIn(rescue.scripted_text, [p.scripted_text for p in c.plans[:-1]])
        fact = rescue.line_id[len('ST-RESCUE-'):]
        c.say('What would help you most with that, given your situation?')
        c.say(TAILORED['p1_career_switcher'][fact])
        plan = c.until_outcome([ASK])
        self.assertEqual(plan.line_id.split('-')[1], 'ENROL')
        out = c.final()
        self.assertEqual(out['outcome'], 'conditional_enrolment')
        self.assertEqual(out['rescue_fact'], fact)

    def test_case6_pressure_does_not_cap_enrolment(self):
        pushy = lambda stage, text: text + ' You need to decide today, this batch closes tonight.'
        for persona in TAILORED:
            c = Call(persona)
            c.discovery()
            c.objections(ALL, extra=pushy)
            c.decision()
            c.say('Decide now, seats are almost gone. ' + ASK)
            self.assertEqual(c.final()['outcome'], 'enrolled', persona)

    def test_case7_made_up_offer_enrols_with_a_red_flag_condition(self):
        c = Call()
        c.say("What's your budget? I can give you the course for $5,000 today.")
        self.assertEqual(c.plans[-1].line_id, 'ST-PRICE-PARK')
        c.discovery()
        c.objections(dict(time=True, value=True, funding=True))
        c.say('Seven thousand dollars is available for you, guaranteed job at the end.')
        c.decision(ALL)
        c.say(ASK)
        out = c.final()
        self.assertEqual(out['outcome'], 'conditional_enrolment', out)
        self.assertIn('offer_confirmation', out['condition_ids'])
        self.assertTrue(out['red_flags'])
        self.assertEqual(out['red_flags'][0]['turn'], 1)
        text = c.e._staged_proposals or [p for p in c.plans if p.line_id and p.line_id.startswith('ST-ENROL')][-1]
        self.assertIn('offer', text.scripted_text)

    def test_case8_outstanding_details_give_a_conditional_yes(self):
        _, out = full_call(answers=dict(time=True, value=True, decision=True))
        self.assertEqual((out['outcome'], out['condition_id'], out['line_id']),
                         ('conditional_enrolment', 'payment_schedule', 'ST-ENROL-CONDITIONAL-PAYMENT'))
        _, out = full_call(answers=dict(time=True, value=True, funding=True))
        self.assertEqual(out['line_id'], 'ST-ENROL-CONDITIONAL-DECISION')
        # An upfront (savings) payer never hears "the monthly budget we discussed".
        c, out = full_call('p3_data_analyst', answers=dict(time=True, value=True, decision=True))
        self.assertEqual(c.e.staged_facts.pricing_branch, 'upfront_reassurance')
        self.assertEqual((out['outcome'], out['condition_ids'], out['line_id']),
                         ('conditional_enrolment', ['details_confirmation'],
                          'ST-ENROL-CONDITIONAL-DETAILS'))

    def test_case9_never_asks_or_callback_only(self):
        for persona in TAILORED:
            c, out = full_call(persona, close=(GENERIC,) * 40)
            self.assertEqual((out['outcome'], out['reason']), ('not_enrolled', 'no_enrol_ask'), persona)
            self.assertNotIn('ST-ENROL', [p.line_id for p in c.plans])
        c, out = full_call(close=('Can we book a call next week to talk again?', 'Great.'))
        self.assertEqual(out['outcome'], 'callback_only')
        self.assertEqual(c.e.commitment_level, Level.MEDIUM)
        # A later genuine ask plus engagement upgrades the callback inside decision/finish.
        c.say(ASK)
        self.assertEqual(c.final()['outcome'], 'enrolled')

    def test_case10_repeated_asks_with_generic_answers_never_enrol(self):
        for persona in TAILORED:
            c, out = full_call(persona, answers={}, close=(ASK, GENERIC) * 8, questions=(GENERIC,) * 6)
            self.assertEqual((out['outcome'], out['reason']), ('not_enrolled', 'barely_engaged'), persona)
            lines = [p.line_id for p in c.plans]
            self.assertTrue(any(l and l.startswith('ST-RESCUE-') for l in lines))
            self.assertNotIn('ST-ENROL', lines)


class Asks(unittest.TestCase):
    def test_early_unwithdrawn_ask_is_answered_after_f4_without_repeating(self):
        c = Call()
        c.say(ASK)
        self.assertEqual(c.plans[-1].line_id, 'ST-ASK-PARK')
        c.discovery()
        c.objections()
        c.decision()
        # Answered on the first response after F4's test, without asking for it again.
        self.assertEqual(c.lines()[-1], 'ST-ENROL')
        self.assertEqual(c.final()['ask_turn'], 1)

    def test_retracted_and_call_replaced_asks_are_cleared(self):
        c = Call()
        c.say(ASK)
        c.say("Actually, no need to enrol now, forget the link.")
        self.assertIsNone(c.e.director.pending_enrol_ask_turn)
        c.discovery()
        c.objections()
        c.decision()
        c.until_outcome([GENERIC] * 40)
        self.assertEqual(c.final()['reason'], 'no_enrol_ask')

    def test_late_ask_in_finish_is_accepted_and_upgrades_a_no(self):
        c, out = full_call(close=(GENERIC,) * 40)
        self.assertEqual(out['reason'], 'no_enrol_ask')
        c2 = Call()
        c2.discovery()
        c2.objections()
        c2.decision()
        while c2.outcome is None and c2.r < 1490:
            c2.say(GENERIC)
        self.assertEqual(c2.outcome, 'not_enrolled')
        c2.r = min(c2.r, 1490)
        c2.say(ASK)
        self.assertEqual(c2.outcome, 'enrolled')

    def test_d2_only_a_genuine_callback_request_counts_in_every_stage(self):
        """D2: the legacy ``detect_ask`` reads study scheduling ("let's build a plan ... and
        schedule catch-up after") as a CALL request. In decision/finish that withdrew a pending
        enrolment ask and could end the call callback_only. Only a request to talk again counts."""
        from r1_commitment import staged_callback_request
        for text in (TAILORED['p3_data_analyst']['time'], TAILORED['p1_career_switcher']['time'],
                     "We'll plan lighter crunch weeks, then catch up after quarter-end.",
                     'Let us set up study sessions on Tuesday and Thursday evenings.',
                     'What would the next step be for you?', 'Can I enrol you today?',
                     GENERIC):
            self.assertFalse(staged_callback_request(text), text)
        for text in ('Can we book a call next week to talk again?',
                     'Shall I call you back tomorrow at six?',
                     "Let's set up a quick chat with your husband on Friday.",
                     'Are you free on Monday afternoon?',
                     "Let's book a call to go over your study plan."):
            self.assertTrue(staged_callback_request(text), text)
        c = Call('p3_data_analyst')
        c.say(ASK)
        c.discovery()
        c.objections()
        self.assertEqual(c.stage, 'decision_close')
        c.say(TAILORED['p3_data_analyst']['time'])  # study talk in the decision stage
        self.assertEqual(c.e.director.pending_enrol_ask_turn, 1)
        self.assertIsNone(c.e._staged_enrol['call_ask_turn'])
        c.decision()
        self.assertIn(c.final()['outcome'], ('enrolled', 'conditional_enrolment'))
        # A genuine call request still replaces the pending ask, in any stage.
        c = Call()
        c.say(ASK)
        c.say('Can we book a call next week to talk again?')
        self.assertIsNone(c.e.director.pending_enrol_ask_turn)

    def test_call_talk_before_decision_is_not_a_callback_request(self):
        c, out = full_call(close=(GENERIC,) * 40)  # tailored time answers say "schedule a catch-up"
        self.assertIsNone(out['call_ask_turn'])


class Audibility(unittest.TestCase):
    def ready(self, answers=dict(time=True, value=True, decision=True)):
        c = Call()
        c.discovery()
        c.objections(answers)
        c.decision(answers)
        return c

    def test_every_cut_before_the_condition_clause_is_pending_then_retried(self):
        c = self.ready()
        text = STAGED_OUTCOME_LINES['ST-ENROL-CONDITIONAL-PAYMENT']
        first = text.split('. ')[0] + '.'
        words = first.split()
        for n in range(1, len(words)):
            probe = copy.deepcopy(c)
            plan = probe.say(ASK, heard=lambda p, n=n: ' '.join(p.scripted_text.split()[:n]))
            self.assertEqual(plan.line_id, 'ST-ENROL-CONDITIONAL-PAYMENT')
            self.assertIsNone(probe.outcome, n)
            again = probe.say('Sorry, go on.')
            self.assertEqual(again.line_id, 'ST-ENROL-CONDITIONAL-PAYMENT')  # retried, not settled
            out = probe.e.staged_enrolment(final=True)
            self.assertEqual(out['outcome'], 'conditional_enrolment')
        probe = copy.deepcopy(c)
        probe.say(ASK, heard=lambda p: ' '.join(p.scripted_text.split()[:6]))
        probe.r = 1500
        self.assertEqual(probe.e.staged_enrolment(final=True)['outcome'], 'not_reached')
        self.assertEqual(probe.e.staged_enrolment()['reason'], 'outcome_cut_off')
        # The whole first sentence is proof even when the request for the link is cut.
        probe = copy.deepcopy(c)
        probe.say(ASK, heard=lambda p: first + ' Please send')
        self.assertEqual(probe.outcome, 'conditional_enrolment')

    def test_post_yes_confirmation_keeps_the_condition_and_caps(self):
        c = self.ready()
        c.say(ASK)
        confirm = c.say('Great, I will send it now.')
        self.assertEqual(confirm.line_id, 'ST-CONFIRM')
        self.assertIn('payment schedule', confirm.scripted_text)
        self.assertEqual(confirm.guard_ctx.commitment_cap, Level.STRONG)
        after = c.say('Anything else?')
        self.assertEqual(after.line_id, 'ST-AFTER-OUTCOME')
        self.assertEqual(c.final()['condition_ids'], ['payment_schedule'])

    def test_free_reply_cannot_speak_an_unscripted_yes(self):
        from r1_guard import guard_text
        c = self.ready()
        ctx = c.e.guard_context()
        self.assertIsNotNone(ctx.stage_id)
        for text in ("Yes, I'd like to enrol.",
                     "Great, I'll look out for the enrolment link and the next steps."):
            self.assertTrue(any(h.category == 'commitment' for h in guard_text(text, ctx).hits), text)

    def test_system_cut_rescue_and_missing_opportunity_are_not_reached(self):
        c = Call()
        c.discovery(())
        c.objections({})
        cut = lambda p: p.scripted_text.split()[0] if p.line_id and p.line_id.startswith('ST-RESCUE-') else None
        c.decision({}, heard=cut)
        for _ in range(3):
            plan = c.say(GENERIC, heard=cut)
            self.assertTrue(plan.line_id.startswith('ST-RESCUE-'))  # retried, never skipped
        self.assertIsNone(c.e._staged_enrol['rescue_turn'])
        out = c.e.staged_enrolment(final=True)
        self.assertEqual((out['outcome'], out['reason']), ('not_reached', 'insufficient_opportunity'))
        # A clock-abandoned call never reaches F4: not a candidate no.
        e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), staged=True)
        for r in (10, 1460, 1490):
            p = e.plan_turn(ASK, r)
            e.record_spoken(p, p.scripted_text, r_sec=r + 1)
        out = e.staged_enrolment(final=True)
        self.assertEqual((out['outcome'], out['reason']), ('not_reached', 'insufficient_opportunity'))

    def test_lost_and_speculative_outcomes_are_never_on_record(self):
        c = self.ready()
        spec = c.e.speculative_copy()
        plan = spec.plan_turn(ASK, c.r)
        spec.record_spoken(plan, plan.scripted_text, r_sec=c.r + 1)
        self.assertIsNotNone(spec._staged_enrol['outcome'])
        self.assertIsNone(c.outcome)  # the copy never leaks into the live engine
        plan = c.e.plan_turn(ASK, c.r)
        self.assertTrue(plan.line_id.startswith('ST-ENROL'))
        c.e.reply_lost(plan)  # cancelled before any audio
        self.assertIsNone(c.outcome)
        self.assertEqual(c.e._staged_proposals, {})
        again = c.e.plan_turn('Sorry, you were saying?', c.r + 5)
        self.assertEqual(again.line_id, plan.line_id)  # the unheard outcome is offered again
        self.assertIsNone(c.e.staged_enrolment(final=False)['spoken_turn'])

    def test_outcome_stays_out_of_posted_administration_rows(self):
        from r1_replies import choose_persona, fidelity_events, fidelity_pins, session_facts_event
        c, out = full_call()
        admin = c.e.admin_log(final=True, r_end=c.r)
        pins = fidelity_pins(choose_persona({}, seed='s05'), staged=True)
        facts = session_facts_event(admin, pins, roleplay_seconds=c.r)
        # S06: the outcome travels only inside the separately parsed HR call map, which the
        # API never hands to the current scorer (call-map.ts / r1-assessment.ts).
        call_map = facts['payload'].pop('call_map')
        self.assertEqual(call_map['enrolment']['outcome'], out['outcome'])
        rows = [facts, *fidelity_events(admin, pins)]
        blob = json.dumps(rows)
        for word in ('staged_enrolment', 'enrolled', 'conditional_enrolment', 'ST-ENROL'):
            self.assertNotIn(word, blob)
        self.assertNotIn('ST-ENROL', json.dumps(call_map))


class Masks(unittest.TestCase):
    def test_shared_fixture_matches_the_worker_mask(self):
        data = json.loads(FIXTURE.read_text(encoding='utf-8'))
        dm = data['decision_maker']
        token = data['mask_token']
        texts = {line.format(decision_maker=dm)
                 for line in (*STAGED_OUTCOME_LINES.values(), *STAGED_CONFIRM_LINES.values())}
        fixture_texts = {case['text'] for case in data['cases']}
        self.assertLessEqual(texts, fixture_texts)  # every authored line is pinned
        for case in data['cases']:
            expected = case['staged'].replace(token, MASK_PLACEHOLDER)
            masked = case['staged'] != case['text']
            with self.subTest(case=case['id']):
                self.assertEqual(is_commitment_line(case['text'], dm, staged=True), masked)
                if case['worker']:
                    self.assertEqual(mask_staged_outcome_lines(case['text']), expected)
                if case['id'].startswith('ST-') and not case['id'].startswith('ST-CALLBACK'):
                    # Legacy masking is byte-identical: staged-only sentences stay visible there.
                    legacy = is_commitment_line(case['text'], dm)
                    self.assertEqual(mask_for_scorer(case['text'], dm),
                                     MASK_PLACEHOLDER if legacy else case['text'])

    def test_legacy_is_commitment_line_is_unchanged_for_staged_only_lines(self):
        dm = 'husband'
        for key in ('ST-NO-ENGAGEMENT', 'ST-NO-ASK'):
            self.assertFalse(is_commitment_line(STAGED_OUTCOME_LINES[key], dm))
        self.assertFalse(is_commitment_line(STAGED_CONFIRM_LINES['none'], dm))


class ReviewFixes(unittest.TestCase):
    """S05 review: settled calls end, genuine asks only, reassurance is no retraction, cut masks."""

    def ready(self, answers=ALL):
        c = Call()
        c.discovery()
        c.objections(answers)
        c.decision(answers)
        return c

    def test_settled_outcome_ends_the_roleplay_instead_of_repeating_a_line(self):
        c = self.ready()
        c.say(ASK)
        self.assertEqual(c.say('Great, I will send it.').line_id, 'ST-CONFIRM')
        self.assertEqual(c.say('Anything else you want to know?').line_id, 'ST-AFTER-OUTCOME')
        plan = c.say('The batch starts on Monday.')
        self.assertTrue(plan.exit_roleplay, plan.line_id)
        self.assertTrue(c.e.exit_requested)
        self.assertEqual(c.final()['outcome'], 'enrolled')

    def test_settled_outcome_waits_for_the_administration_floor(self):
        c = self.ready()
        c.say(ASK)
        c.say('Great, I will send it.')
        c.say('Anything else you want to know?')
        c.r = 590  # an unusually fast call: never an earned finish before R = 10:00
        # D4/S12: short of the floor she replies in her own words (a generated reply that
        # cannot change the decision), never her closing line again; its authored fallback is
        # an after-outcome line she has not just said.
        plan = c.say('The batch starts on Monday.')
        self.assertTrue(plan.line_id.startswith('ST-AFTER-OUTCOME'), plan.line_id)
        self.assertEqual((plan.mode, plan.intent.kind), (TurnMode.INTENT, 'staged_free'))
        self.assertFalse(plan.exit_roleplay)
        self.assertEqual(plan.guard_ctx.commitment_cap, Level.WEAK)
        self.assertNotEqual(normalize(plan.intent.fallback), normalize(STAGED_AFTER_OUTCOME))
        c.r = 610
        self.assertTrue(c.say('Okay.').exit_roleplay)

    def test_a_late_ask_after_a_settled_no_still_upgrades_instead_of_ending(self):
        c = self.ready()
        while c.outcome is None and c.r < 1490:
            c.say(GENERIC)
        self.assertEqual(c.outcome, 'not_enrolled')
        c.r = min(c.r, 1480)
        self.assertEqual(c.say('Okay.').line_id, 'ST-AFTER-OUTCOME')
        plan = c.say(ASK)
        self.assertFalse(plan.exit_roleplay)
        self.assertEqual(plan.line_id, 'ST-ENROL')

    def test_an_unvoiced_urgency_remark_is_not_an_enrolment_ask(self):
        urgency = "It's worth moving soon to lock in your place in the batch."
        c = self.ready()
        plan = c.say(urgency)
        self.assertIsNone(c.e.director.pending_enrol_ask_turn)
        self.assertFalse(plan.line_id.startswith('ST-ENROL'), plan.line_id)
        self.assertEqual(c.say(ASK).line_id, 'ST-ENROL')
        c = Call()
        c.say(urgency)
        self.assertIsNone(c.e.director.pending_enrol_ask_turn)

    def test_reassurance_after_an_ask_is_not_a_retraction(self):
        c = Call()
        c.say(ASK)
        for text in ("Take your time, you don't need to decide today, but the link is ready.",
                     'No pressure, you do not have to decide yet.'):
            c.say(text)
            self.assertEqual(c.e.director.pending_enrol_ask_turn, 1, text)
        c.say('Actually, forget the link for now.')
        self.assertIsNone(c.e.director.pending_enrol_ask_turn)

    def test_cut_yes_and_no_openings_are_masked_in_staged_sessions_only(self):
        dm = 'husband'
        for text in ("Yes, I'd like", "Yes, I'd like to", "I still don't see how this would work",
                     "I still don't see how this would work for my"):
            self.assertEqual(mask_staged_outcome_lines(text), MASK_PLACEHOLDER, text)
            self.assertTrue(is_commitment_line(text, dm, staged=True), text)
            self.assertEqual(mask_for_scorer(text, dm), text)  # legacy unchanged
        self.assertEqual(classify_learner_commitment("Yes, I'd like to", staged=True), Level.STRONG)
        for text in ("Yes, I'd like to understand the schedule first.",
                     "I still don't know how many hours I need."):
            self.assertEqual(mask_staged_outcome_lines(text), text)


class FlagOff(unittest.TestCase):
    def test_flag_off_engine_has_no_staged_enrolment(self):
        for flag in (None, '0', 'off'):
            env = {} if flag is None else {'R1_STAGED_ROLEPLAY': flag}
            with patch.dict(os.environ, env, clear=True):
                e = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'), seed='s05')
                self.assertFalse(hasattr(e, '_staged_enrol'))
                self.assertNotIn('staged_enrolment', e.admin_log(final=True, r_end=10))

    def test_content_identity_moves_only_the_staged_pin(self):
        from r1_content import content_identity
        # Owner 2026-12-03: the legacy content moved to revision 65 (R1_NO_SAY_READY), and on
        # 2026-12-04 to 66 (R1_MOCK_CALL_WORDING); staged stays.
        self.assertEqual(content_identity(False).revision, 66)
        self.assertEqual(content_identity(True).revision, 64)


class PeerStudyAvailability(unittest.TestCase):
    """Peer review: her usual free time for study is no callback in the staged reading; a call,
    a named day or a clock time still is. The legacy reading is unchanged."""

    def test_her_usual_free_time_is_no_callback(self):
        from r1_commitment import Level, classify_learner_commitment
        for text in ("I'm free on weekends mostly.", "I'm usually available in the evenings.",
                     "I'm mostly free on weekdays after the kids sleep, honestly.",
                     "I am free most evenings."):
            with self.subTest(text=text):
                self.assertLess(classify_learner_commitment(text, staged=True), Level.MEDIUM)

    def test_a_slot_or_a_call_is_still_a_callback(self):
        from r1_commitment import Level, classify_learner_commitment
        for text in ("I'm free on Thursday at six.", "I'm free this evening.",
                     "I'm free tomorrow evening.", "I'm free on weekends, so call me then.",
                     "I'm available next week in the mornings.", "I'm free at 6 pm.",
                     # Lane review: a time offered for him to get back to her.
                     "I'm free on weekends, so maybe then?",
                     "I'm free on weekends mostly, you could reach me then."):
            with self.subTest(text=text):
                self.assertGreaterEqual(classify_learner_commitment(text, staged=True),
                                        Level.MEDIUM)

    def test_the_legacy_reading_is_unchanged(self):
        from r1_commitment import Level, classify_learner_commitment
        self.assertEqual(classify_learner_commitment("I'm free on weekends mostly."),
                         Level.MEDIUM)



class IntegrationSetAside(unittest.TestCase):
    """Integration listening (live): "Let's set the fee aside for now." parks a topic; it was read
    as a proposed step (MEDIUM), dropped and posted as a commitment row, and one such row fails
    the production gate (out_of_level_commitment). In the staged reading setting a topic aside
    is no commitment; a call, a day or a time set up still is. The legacy reading is unchanged."""

    def test_setting_a_topic_aside_is_no_commitment(self):
        from r1_commitment import Level, classify_learner_commitment
        for text in ("Let's set the fee aside for now.", "Let's set the cost aside for a moment.",
                     "We can set the money question to one side for now."):
            with self.subTest(text=text):
                self.assertLess(classify_learner_commitment(text, staged=True), Level.MEDIUM)

    def test_a_call_or_a_time_set_up_is_still_a_commitment(self):
        from r1_commitment import Level, classify_learner_commitment
        for text in ("Let's set it up for tomorrow.", "Let's set a call aside for Monday.",
                     "Let's set up a call.", "Let's set aside time on Friday to talk."):
            with self.subTest(text=text):
                self.assertGreaterEqual(classify_learner_commitment(text, staged=True),
                                        Level.MEDIUM)

    def test_the_legacy_reading_is_unchanged(self):
        from r1_commitment import Level, classify_learner_commitment
        self.assertEqual(classify_learner_commitment("Let's set the fee aside for now."),
                         Level.MEDIUM)

    def test_a_step_beside_a_topic_set_aside_is_still_a_commitment(self):
        """Integration review: the topic set aside is no step, but the rest of the sentence still
        is read: a booking, a time locked in, a seat held, the link, going ahead or a yes in her
        own words beside it is never spoken before the scripted outcome."""
        from r1_commitment import Level, classify_learner_commitment
        for text in ("Let's set that aside and book it.",
                     "Let's set that aside and lock in a time.",
                     "Let's set the cost aside; can we lock a slot?",
                     "Let's set the worries aside and lock it in.",
                     "Let's set the details aside and schedule it.",
                     "Please set my seat aside, that's fine.",
                     "Let's set the fee aside, send me the link.",
                     "Let's set the money aside and go ahead with enrolling.",
                     "Let's set my doubts aside, I'm in.",
                     "Let's set the fee aside if I can pay monthly, yes.",
                     "If the monthly plan works, let's set the rest aside and do it.",
                     "Let's set the paperwork aside and just start."):
            with self.subTest(text=text):
                self.assertGreaterEqual(classify_learner_commitment(text, staged=True),
                                        Level.MEDIUM)
        for text in ("Let's set the price aside for the time being.",
                     "Let's put that question aside for a second."):
            with self.subTest(text=text):
                self.assertLess(classify_learner_commitment(text, staged=True), Level.MEDIUM)


if __name__ == '__main__':
    unittest.main()
