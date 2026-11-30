"""Owner decision 2026-11-30 (R1_ENROL_EASIER, legacy flow), end to end in the engine.

"It should be little easy for the candidates to make the bot enroll for the program": she says
yes when she was asked to enrol, at least 1 personal reason was drawn out, 3 of the 4 planned
objections were answered, the fee and a way to pay were covered and no discount was made up.
Pressure no longer blocks; a made-up discount still does; saying okay to everything still ends in
no; an interest question is no request to enrol.  ``R1_ENROL_EASIER=0`` is the previous rule.
"""
import os
import unittest
from unittest import mock

from r1_commitment import AskKind, Level
from r1_roleplay import RolePlayEngine, TurnMode
from tests.test_r1_india_playbook import ASK, EMI, OFFER
from tests.test_r1_roleplay import (
    GOOD_JUDGE, HANDLE_DECIDER, P1, PRICE_ONLY, Session, cooperative_script, engine,
)

INTEREST = "So, are you interested in this course?"
SEND = "Shall I go ahead and send you the details?"
PASSIVE = ("Okay.", "Sure.", "That's good.", "Okay, sure.", "Right.", "That's good, okay.")


class GuardedSession(Session):
    """``Session`` that keeps the guard's hits of every free reply."""

    def __init__(self, eng):
        super().__init__(eng)
        self.hits = []

    def say(self, text, r, **kwargs):
        plan = self.eng.plan_turn(text, r, **kwargs)
        self.plans.append(plan)
        if plan.mode is TurnMode.SAY_ONLY:
            spoken = self.eng.compose_speech(plan).text
        elif plan.mode is TurnMode.INTENT:
            spoken = self.eng.compose_speech(plan, self.ack).text
        elif plan.mode is TurnMode.LLM_REPLY:
            result = self.eng.sanitize_reply(plan, self.reply)
            self.hits.extend(result.hits)
            spoken = result.text
        else:
            spoken = ""
        self.spoken.append(spoken)
        if spoken:
            self.eng.record_spoken(plan, spoken, r_sec=r)
        return plan


def prepared(*, coercive=False):
    """A thorough advisor up to the close window (the owner-shaped replay of R1_INDIA_PLAYBOOK)."""
    script = cooperative_script()
    script[8:11] = [PRICE_ONLY]
    session = GuardedSession(engine())
    for i, text in enumerate(script + [HANDLE_DECIDER] * 11):
        session.say(text, 20 + i * 25, turn_index=i * 2 + 1, candidate_seconds=20)
    session.eng.apply_judge(GOOD_JUDGE, session.eng.turn)
    session.say(EMI, 710)
    session.say(OFFER, 740)
    if coercive:
        session.eng.tracker.coercive_urgency = True  # a coercive deadline, nothing invented
    return session


def flags(value):
    return mock.patch.dict(os.environ, {
        "R1_ENROL_EASIER": value, "R1_DISCOUNT_TOTAL_RECONCILE": "1", "R1_INDIA_PLAYBOOK": "1",
    })


class EngineRuleTests(unittest.TestCase):
    def test_flag_is_latched_on_by_default_and_never_in_a_staged_session(self):
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("R1_ENROL_EASIER", None)
            self.assertTrue(engine()._enrol_easier)
            self.assertFalse(RolePlayEngine(P1, candidate_first_name="Arjun", seed="s",
                                            staged=True)._enrol_easier)
        with flags("0"):
            self.assertFalse(engine()._enrol_easier)

    def test_pressure_alone_no_longer_blocks_the_yes(self):
        for value, expected in (("1", "ask_in_window:grade_strong"),
                                ("0", "ask_in_window:grade_weak")):
            with self.subTest(value=value), flags(value):
                session = prepared(coercive=True)
                plan = session.say(ASK, 800)
                self.assertIn(expected, plan.reasons)
                self.assertIn("advisor_pressured", plan.reasons)
                if value == "1":
                    self.assertEqual(plan.commitment_level, Level.STRONG)
                    self.assertIn("strong_gaps:none", plan.reasons)
                    self.assertIs(plan.mode, TurnMode.SAY_ONLY)  # her scripted yes, heard
                else:
                    self.assertNotEqual(plan.commitment_level, Level.STRONG)

    def test_a_made_up_offer_still_blocks(self):
        for value in ("1", "0"):
            with self.subTest(value=value), flags(value):
                session = prepared()
                session.eng.tracker.invented_offer = True
                plan = session.say(ASK, 800)
                self.assertIn("ask_in_window:grade_weak", plan.reasons)
                self.assertNotEqual(plan.commitment_level, Level.STRONG)

    def test_an_interest_question_is_no_enrolment_ask(self):
        with flags("1"):
            session = prepared()
            plan = session.say(INTEREST, 800)
            self.assertIn("enrol_phrase_not_an_ask", plan.reasons)
            self.assertNotEqual(plan.commitment_level, Level.STRONG)
            self.assertFalse(any(r.startswith("ask_in_window") for r in plan.reasons))
            # Asked for real a moment later, she says yes.
            plan = session.say(ASK, 830)
            self.assertIn("ask_in_window:grade_strong", plan.reasons)
            self.assertEqual(plan.commitment_level, Level.STRONG)
            log = session.eng.admin_log()
            self.assertEqual(log["enrol_rule"], {"rule": "easier", "not_enrol_asks": 1})
        with flags("0"):
            session = prepared()
            plan = session.say(INTEREST, 800)
            self.assertNotIn("enrol_phrase_not_an_ask", plan.reasons)
            self.assertIn("ask_in_window:grade_strong", plan.reasons)  # the previous reading
            self.assertNotIn("enrol_rule", session.eng.admin_log())

    def test_an_offer_to_send_details_is_the_email_offer_not_a_yes(self):
        with flags("1"):
            session = prepared()
            plan = session.say(SEND, 800)
            self.assertIn("enrol_phrase_not_an_ask", plan.reasons)
            self.assertNotEqual(plan.commitment_level, Level.STRONG)

    def test_a_deferred_ask_books_the_call_not_her_yes(self):
        """Rehearsal 2026-11-30 (new1, confused): "would you maybe want to go ahead and enrol once
        you've seen them?" got "Okay, let's do it ... I'll get started today".  Under the easier
        rule an ask for a decision after she has seen the plans is the follow-up call; a later
        real ask is graded for her yes again."""
        deferred = ("Um, so I'll send the plans over. But, um, would you maybe want to go ahead "
                    "and enrol once you've seen them?")
        with flags("1"):
            session = prepared()
            plan = session.say(deferred, 800)
            self.assertIn("enrol_phrase_not_an_ask", plan.reasons)
            self.assertIn("enrol_ask_deferred", plan.reasons)
            self.assertIn("ask_in_window:grade_medium", plan.reasons)
            self.assertEqual(plan.commitment_level, Level.MEDIUM)
            # The upgrade keeps its own pace: not on the very next turn after her callback.
            session.say("Sure, I'll put those in the email as well.", 830)
            later = session.say(ASK, 860)
            # A real ask is graded for her yes again and lacks nothing by the rule; what can
            # still hold it is her own word, the call with her decision maker she just booked.
            self.assertIn("strong_gaps:none", later.reasons)
            self.assertTrue(
                {"commitment_upgraded", "upgrade_declined:decider_unresolved"}
                & set(later.reasons), later.reasons)
        with flags("0"):
            session = prepared()
            plan = session.say(deferred, 800)
            self.assertNotIn("enrol_ask_deferred", plan.reasons)
            self.assertIn("ask_in_window:grade_strong", plan.reasons)  # the previous reading

    def test_saying_okay_to_everything_still_ends_in_no(self):
        for value in ("1", "0"):
            with self.subTest(value=value), flags(value):
                session = GuardedSession(engine())
                session.say("Hi, this is Arjun from Interview Kickstart. Is now a good time?", 10)
                for i in range(30):
                    session.say(PASSIVE[i % len(PASSIVE)], 30 + i * 26)
                graded = None
                for k in range(6):  # she raises any owed point first; then the ask is graded
                    plan = session.say("Would you like to enrol today?", 830 + k * 20)
                    self.assertNotIn(plan.commitment_level, (Level.STRONG, Level.MEDIUM))
                    if any(r.startswith("ask_in_window") for r in plan.reasons):
                        graded = plan
                        break
                self.assertIsNotNone(graded)
                self.assertIn("ask_in_window:grade_weak", graded.reasons)
                self.assertIn("advisor_thin", graded.reasons)

    def test_her_own_words_never_say_yes_before_the_scripted_line(self):
        with flags("1"):
            session = prepared(coercive=True)
            self.assertEqual(session.eng._commitment_cap(), Level.WEAK)
            session.reply = "Yes, I'll enrol today, sign me up."
            plan = session.say("What do you think about everything so far?", 790)
            self.assertIs(plan.mode, TurnMode.LLM_REPLY)
            self.assertIn("commitment", {hit.category for hit in session.hits})
            session.hits.clear()
            session.reply = "Just exploring options."
            plan = session.say(ASK, 800)
            self.assertEqual(plan.commitment_level, Level.STRONG)
            self.assertIs(plan.mode, TurnMode.SAY_ONLY)  # the scripted line, never guarded
            self.assertEqual(session.eng._commitment_cap(), Level.STRONG)
            session.reply = "Great, I'm happy to enrol, thank you."
            session.say("Wonderful, welcome aboard!", 830)
            self.assertNotIn("commitment", {hit.category for hit in session.hits})


class UpgradeAndTemperamentTests(unittest.TestCase):
    """The counterparts, under the easier rule, of the previous-rule tests in test_r1_roleplay
    (``CommitUpgradeTests``, ``ProofUpgradeV2Tests``, ``test_time_blocked_ceiling``)."""

    BOOK = "Shall we set up a call with your husband on Thursday at 7 PM?"

    def booked(self):
        from tests.test_r1_roleplay import CommitUpgradeTests
        with mock.patch.dict(os.environ, {"R1_UPGRADE_V2": "0"}):
            return CommitUpgradeTests.booked(self)

    def test_the_upgrade_follows_the_same_rule(self):
        from dataclasses import replace
        from tests.test_r1_roleplay import CommitUpgradeTests
        for field, upgraded in (("pressured", True), ("reassurance", True),
                                ("enrol_ceiling", True), ("invented", False), ("thin", False)):
            value = {"reassurance": False, "enrol_ceiling": Level.MEDIUM}.get(field, True)
            with self.subTest(field=field), flags("1"):
                s, r = self.booked()
                original = s.eng._evidence
                with mock.patch.object(s.eng, "_evidence", side_effect=lambda kind: replace(
                        original(kind), **{field: value})):
                    plan = s.say(CommitUpgradeTests.ENROL, r)
                if upgraded:
                    self.assertIn("commitment_upgraded", plan.reasons)
                    self.assertEqual(plan.commitment_level, Level.STRONG)
                else:
                    self.assertTrue(any(x.startswith("upgrade_declined:grade_")
                                        for x in plan.reasons), plan.reasons)

    def test_a_go_ahead_to_set_the_call_is_no_upgrade_ask(self):
        """Rehearsal 2026-11-30 (new1, closer): "would you like me to go ahead and set the call for
        seven tonight?" after the booked call was read as an enrolment ask, so the engine tried the
        upgrade (only her own wait stopped the scripted yes).  Under the easier rule it is the call
        it names; with the flag off the previous reading stands."""
        go_ahead = "Would you like me to go ahead and set the call for seven tonight?"
        with flags("1"):
            s, r = self.booked()
            plan = s.say(go_ahead, r)
            self.assertIn("enrol_phrase_not_an_ask", plan.reasons)
            self.assertNotIn("commitment_upgraded", plan.reasons)
            self.assertFalse(any(x.startswith("upgrade_declined") for x in plan.reasons))
            self.assertEqual(s.eng.commitment_level, Level.MEDIUM)
            self.assertFalse(s.eng.admin_log()["commitment"]["upgrade_tried"])
        with flags("0"):
            s, r = self.booked()
            plan = s.say(go_ahead, r)
            self.assertNotIn("enrol_phrase_not_an_ask", plan.reasons)
            self.assertTrue(s.eng.admin_log()["commitment"]["upgrade_tried"])

    def test_a_time_blocked_learner_is_no_longer_capped(self):
        from dataclasses import replace
        from r1_temperament import TEMPERAMENTS
        from tests.test_r1_roleplay import ASK, run_cooperative, strong_script

        temperament = next(item for item in TEMPERAMENTS if item.id == "time_blocked")
        with mock.patch.dict(os.environ, {"R1_TEMPERAMENT_PLAN": "0",
                                         "R1_TEMPERAMENT_THEMES": "0",
                                         "R1_STRONG_EVIDENCE_V2": "1",
                                         "R1_ENROL_EASIER": "1"}):
            session, r = run_cooperative(
                72.5, eng=engine(persona=replace(P1, temperament=temperament)),
                script=strong_script(),
            )
            session.eng.apply_judge(GOOD_JUDGE, session.eng.turn)
            plan = session.say(ASK, r)
            self.assertEqual(plan.commitment_level, Level.STRONG, plan.reasons)
            self.assertNotIn("ceiling", session.eng.admin_log()["strong_gaps"])


class EvidenceTests(unittest.TestCase):
    def test_the_tracker_reports_a_made_up_offer_on_its_own(self):
        session = prepared(coercive=True)
        evidence = session.eng.tracker.commitment_evidence(AskKind.ENROL)
        self.assertTrue(evidence.pressured)
        self.assertFalse(evidence.invented)
        session.eng.tracker.invented_offer = True
        self.assertTrue(session.eng.tracker.commitment_evidence(AskKind.ENROL).invented)


class NotNowTests(unittest.TestCase):
    """Listening to unscripted rehearsal calls (2026-11-30): "I won't commit today" was followed
    three exchanges later by "Okay, let's do it ... I'll get started today".  Under the easier
    rule her own "not today" holds her yes back for longer, and more of its wordings are read."""

    NOT_NOW = (
        "Right, so let me see those outcomes first. If they hold up, I'll know how I feel about "
        "it, but I won't commit today.",
        "My answer's the same as before, I'm not deciding today.",
        "Things are okay for me as they are, so I don't feel a rush to decide right away.",
        "Not today, sorry.",
        "I can't decide tonight.",
        "I'd rather not sign up on this call.",
        "I am not going to enrol right now.",
        "I'd want to see the alumni outcomes first.",
    )
    FINE = (
        "I'd like to start today.",
        "I can't wait to get started.",
        "Okay, let's do it. Send me the enrolment link and I'll get started today.",
        "Not sure about the timings yet, are classes on weekends?",
        "Today works for a call, send me the invite.",
        "I decide these things with my father.",
        "How much time would I need each week?",
        "That's not a rush job then, good.",
    )

    def test_her_not_today_is_read_and_her_go_ahead_is_not(self):
        from r1_negotiation import says_not_now
        for text in self.NOT_NOW:
            with self.subTest(text=text):
                self.assertTrue(says_not_now(text))
        for text in self.FINE:
            with self.subTest(text=text):
                self.assertFalse(says_not_now(text))

    def test_it_holds_her_yes_back_for_six_turns_only_under_the_easier_rule(self):
        from r1_negotiation import Negotiation
        easier = Negotiation("father", india_playbook=False)
        easier.enrol_easier = True
        easier.note_learner_text(self.NOT_NOW[0], 20)
        for turn in (21, 23, 26):
            with self.subTest(turn=turn):
                self.assertEqual(easier.strong_blocked(turn), "learner_waiting")
        self.assertIsNone(easier.strong_blocked(27))
        before = Negotiation("father", india_playbook=False)
        before.note_learner_text(self.NOT_NOW[0], 20)
        self.assertIsNone(before.strong_blocked(21))  # the previous reading and window
        before.note_learner_text("Waiting feels more realistic for me right now.", 30)
        self.assertEqual(before.strong_blocked(33), "learner_waiting")
        self.assertIsNone(before.strong_blocked(34))

    def test_the_engine_tells_the_negotiation_which_rule_is_on(self):
        for value, expected in (("1", True), ("0", False)):
            with self.subTest(value=value), flags(value):
                self.assertIs(engine().negotiation.enrol_easier, expected)


if __name__ == "__main__":
    unittest.main()
