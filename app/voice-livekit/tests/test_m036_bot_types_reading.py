"""0169 phone bot types: the pure parts in ``phone_interest`` (cold / warm / reactivation)."""

from __future__ import annotations

import hashlib
import itertools
import os
import unittest
from unittest.mock import patch

import phone_interest as pi

ROLES = ("Sales Program Advisor US", "SDE 2", "Night Shift Advisor")


def _sha12(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()[:12]


class TestColdIsTheExistingConstants(unittest.TestCase):
    """K3.2: every cold field IS the existing object (identity, not a copy)."""

    def test_cold_texts_are_the_existing_constants(self):
        t = pi.opener_texts(pi.COLD)
        self.assertIs(t, pi.COLD_TEXTS)
        self.assertIs(t.pitch_instruction, pi.interest_line_instruction)
        self.assertIs(t.pitch_text, pi.interest_line_text)
        self.assertIs(t.pitch_clean, pi.interest_line_clean)
        self.assertIs(t.rule, pi.SOURCE_NEUTRAL_RULE)
        self.assertIs(t.answer_instruction, pi.INTEREST_ANSWER_INSTRUCTION)
        self.assertIs(t.decide_instruction, pi.INTEREST_DECIDE_INSTRUCTION)
        self.assertIs(t.reask_instruction, pi.INTEREST_REASK_INSTRUCTION)
        self.assertIs(t.clarify_instruction, pi.INTEREST_CLARIFY_INSTRUCTION)
        self.assertIs(t.clarify_reask_instruction, pi.INTEREST_CLARIFY_REASK_INSTRUCTION)
        self.assertIs(t.declined_close_instruction, pi.INTEREST_DECLINED_CLOSE_INSTRUCTION)
        self.assertIs(t.decision_fallback, pi.INTEREST_DECISION_FALLBACK_TEXT)
        self.assertIs(t.silence_nudge, pi.INTEREST_SILENCE_NUDGE_TEXT)
        self.assertIs(t.yes_rider, pi.yes_turn_rider)

    def test_anything_but_warm_or_reactivation_is_cold(self):
        for value in (None, "", "cold", "hot", 1):
            self.assertIs(pi.opener_texts(value), pi.COLD_TEXTS)
        self.assertIs(pi.opener_texts("warm"), pi.WARM_TEXTS)
        self.assertIs(pi.opener_texts("reactivation"), pi.REACTIVATION_TEXTS)

    def test_cold_constants_keep_their_bytes(self):
        # The PR #538 texts, pinned again here so a slip in this PR shows twice.
        self.assertEqual(_sha12(pi.interest_line_instruction("Sales Program Advisor")), "f064b34d2381")
        self.assertEqual(pi.INTEREST_DECISION_FALLBACK_TEXT, "Would you be interested in taking this further?")
        self.assertEqual(pi.INTEREST_SILENCE_NUDGE_TEXT,
                         "Are you still there? Would you be interested in taking this further?")
        self.assertEqual(pi.call_summary(interest_on=True, interest_return=False, consent_availability=True),
                         {"error_type": "phone_call_opener", "error_category": "interest_on",
                          "schema": "pitch", "phase": "consent_availability"})


class TestOpenerType(unittest.TestCase):
    def _run(self, flag, bot_type, *, interest="on", openers=None, master="on"):
        env = {"PHONE_M036_BUNDLE": master, "PHONE_INTEREST_CHECK": interest}
        if openers is not None:
            env["PHONE_BOT_TYPE_OPENERS"] = openers
        with patch.dict(os.environ, env, clear=False):
            if openers is None:
                os.environ.pop("PHONE_BOT_TYPE_OPENERS", None)
            return pi.opener_type(flag, bot_type)

    def test_opener_type_table(self):
        for flag, bot_type, interest, openers, master in itertools.product(
                (True, False, None), (None, "cold", "warm", "reactivation", "hot"),
                ("on", "off"), (None, "on", "off", "OFF "), ("on", "off")):
            got = self._run(flag, bot_type, interest=interest, openers=openers, master=master)
            if interest != "on" or master != "on":
                want = None
            elif bot_type in ("warm", "reactivation"):
                want = bot_type if (openers is None or openers.strip().lower() == "on") else None
            elif bot_type == "cold" or (bot_type is None and flag is True):
                want = "cold"
            else:
                want = None
            with self.subTest(flag=flag, bot_type=bot_type, interest=interest, openers=openers, master=master):
                self.assertEqual(got, want)

    def test_old_api_without_bot_type_is_cold(self):
        self.assertEqual(self._run(True, None), "cold")
        self.assertIsNone(self._run(False, None))

    def test_openers_switch_launch_default_is_on(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PHONE_BOT_TYPE_OPENERS", None)
            self.assertTrue(pi.bot_type_openers_enabled())


R = "Sales Program Advisor US"
K = "at Interview Kickstart"

WARM_GOOD = [
    (pi.warm_pitch_text(R), R), (pi.warm_pitch_text("SDE 2"), "SDE 2"),
    (pi.warm_pitch_text("Night Shift Advisor"), "Night Shift Advisor"),
    (f"This is about the {R} role {K}, and thanks so much for applying for it. Are you still interested in taking this further?", R),
    (f"So this is regarding the {R} role {K}. Thank you for applying! Are you still interested in this role?", R),
    (f"Just to confirm, I'm calling about the {R} role {K}, and thanks for your application. Would you still like to take this further?", R),
    (f"This is about the SDE 2 role {K}. Thanks for applying. Are you still interested in taking this further?", "SDE 2"),
    (f"This is about the Night Shift Advisor role {K}, thank you for applying. Are you still keen on taking it forward?", "Night Shift Advisor"),
    (f"It's about the {R} role {K}. Thank you for applying for it. Would you still like to go ahead?", R),
    (f"This call is about the {R} role {K}, and thanks a lot for applying. Is this still something you're interested in?", R),
    (f"Just confirming, this is about the {R} role {K}. Many thanks for applying. Are you still interested in this opportunity?", R),
    (f"This is regarding the {R} role {K}, thanks for applying for it. Do you still want to take this further?", R),
    (f"This is about the {R} role {K}. Thank you for your application. Are you still interested?", R),
]
WARM_BAD = [
    ("Thanks for applying. Are you still interested in taking this further?", R),  # no role
    (f"Hi there! This is about the {R} role {K}. Thanks for applying. Are you still interested?", R),  # greets
    (f"This is about the {R} role {K}. Thanks for applying. Are you still interested? Can we start?", R),  # two questions
    (f"This is about the {R} role {K}. Thanks for applying, let's begin.", R),  # no question
    (f"This is about the {R} role {K}. Thanks for applying. What made you apply?", R),  # open question
    (f"Are you still interested in the {R} role {K}? Thanks for applying.", R),  # question not last
    (f"This is about the {R} role {K}. Are you still interested in taking this further?", R),  # no application word
    (f"This is about the {R} role {K}. Thanks for applying on Naukri. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying through LinkedIn. Are you still interested?", R),
    (f"This is about the {R} role {K}. We came across your application. Are you still interested?", R),
    (f"This is about the {R} role {K}. We found your application in our database. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying via our portal. Are you still interested?", R),
    (f"This is about the {R} role {K}. You were referred and applied. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying on Indeed. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying yesterday. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying recently. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying last week. Are you still interested?", R),
    (f"This is about the {R} role {K}. You applied a few days ago. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying on Monday. Are you still interested?", R),
    (f"This is about the {R} role {K}. You applied 3 days back. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, you have been shortlisted. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, your profile was selected. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, we reviewed it. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, you cleared the first step. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, you are in the next round. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, your background stood out. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, we were impressed. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, you look like a great fit. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, a strong match. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, the salary is good. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, the CTC is ten lakh. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, the office location is Pune. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, it is a night shift. Are you still interested?", R),
    (f"This is about the {R} role {K}. Thanks for applying, the timings are flexible. Are you still interested?", R),
    (f"This is about the {R} role {K}. " + "Thanks so much for applying, " * 10 + "are you still interested?", R),  # too long
]

REACT_GOOD = [
    (pi.reactivation_pitch_text(R), R), (pi.reactivation_pitch_text("SDE 2"), "SDE 2"),
    (pi.reactivation_pitch_text("Night Shift Advisor"), "Night Shift Advisor"),
    (f"This is about the {R} role {K}. We were in touch with you earlier about an opportunity, and this role has opened up again. Would you like to be considered for it?", R),
    (f"Just to confirm, this is about the {R} role {K}. Interview Kickstart was in touch with you before about an opportunity, and the role is open again. Would you be interested in being considered?", R),
    (f"So, this is regarding the {R} role {K}. We had been in touch with you earlier, and this role has reopened. Would you be interested in being considered for it?", R),
    (f"This is about the {R} role {K}: we were in touch previously about an opportunity, and it has opened up again. Would you like to be considered?", R),
    (f"This call is about the {R} role {K}. We were in touch earlier about an opportunity with us, and this role is open again, so would you be interested in being considered for it?", R),
    (f"This is about the SDE 2 role {K}. We were in touch with you earlier, and the role has opened up again. Would you like to be considered for it?", "SDE 2"),
    (f"This is about the Night Shift Advisor role {K}. We were in touch before about an opportunity, and this role is open again. Would you be interested in being considered?", "Night Shift Advisor"),
    (f"It's about the {R} role {K}. We were in touch with you earlier about an opportunity here, and the role has re-opened. Are you interested in being considered for it?", R),
    (f"This is regarding the {R} role {K}. Our team was in touch with you earlier, and this role has opened up again. Would you like us to consider you for it?", R),
    (f"Just to confirm, it's the {R} role {K}. We were previously in touch about an opportunity, and the role is open again. Would you be interested in being considered?", R),
]
REACT_BAD = [
    (f"Would you be interested in being considered for a role {K}? We were in touch earlier and it has opened again.", R),  # no role, question first
    (f"Hello! This is about the {R} role {K}. We were in touch earlier, and it has opened up again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch earlier, and it has opened up again. Would you like to be considered? Shall we start?", R),
    (f"This is about the {R} role {K}. We were in touch earlier, and it has opened up again, so let's begin.", R),
    (f"This is about the {R} role {K}. We were in touch earlier, and it has opened up again. What do you think?", R),
    (f"This is about the {R} role {K}. We were in touch earlier about an opportunity. Would you like to be considered for it?", R),  # no reopening
    (f"This is about the {R} role {K}. The role has opened up again. Would you like to be considered for it?", R),  # no earlier contact
    (f"This is about the {R} role {K}. We spoke earlier, and the role has opened up again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We had spoken before, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We talked earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. I called you before, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. Last time we were in touch, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. After your previous interview with us earlier, it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. You reached the final round earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. You were not selected and rejected earlier, but it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. You were shortlisted earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We made you an offer earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. It didn't work out earlier, but it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. Our process ended earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch a while ago, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch last year, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch a few months back, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch some weeks earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch in 2025, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. Your background stood out earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. You applied earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. Your application was with us before, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We found your profile on LinkedIn before, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. You were in our database before, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We came across you earlier, and it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch earlier, it is open again with a better salary. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch earlier, it is open again in our Pune office. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. We were in touch earlier and we were impressed, it is open again. Would you like to be considered?", R),
    (f"This is about the {R} role {K}. " + "We were in touch earlier and it has opened up again, " * 5 + "would you like to be considered?", R),
]


class TestPitchChecks(unittest.TestCase):
    def test_warm_pitch_check_table(self):
        self.assertGreaterEqual(len(WARM_GOOD), 12)
        self.assertGreaterEqual(len(WARM_BAD), 30)
        for text, role in WARM_GOOD:
            with self.subTest(good=text):
                self.assertTrue(pi.warm_pitch_clean(text, role))
        for text, role in WARM_BAD:
            with self.subTest(bad=text):
                self.assertFalse(pi.warm_pitch_clean(text, role))

    def test_reactivation_pitch_check_table(self):
        self.assertGreaterEqual(len(REACT_GOOD), 12)
        self.assertGreaterEqual(len(REACT_BAD), 30)
        for text, role in REACT_GOOD:
            with self.subTest(good=text):
                self.assertTrue(pi.reactivation_pitch_clean(text, role))
        for text, role in REACT_BAD:
            with self.subTest(bad=text):
                self.assertFalse(pi.reactivation_pitch_clean(text, role))

    def test_fixed_fallbacks_pass_their_own_checker(self):
        for role in ROLES:
            with self.subTest(role=role):
                self.assertTrue(pi.warm_pitch_clean(pi.warm_pitch_text(role), role))
                self.assertTrue(pi.reactivation_pitch_clean(pi.reactivation_pitch_text(role), role))
                # the warm correction line is the cold line's content: it passes the cold checker
                self.assertTrue(pi.interest_line_clean(pi.warm_denial_text(role), role))

    def test_the_cold_line_fails_both_new_checkers(self):
        cold = pi.interest_line_text(R)
        self.assertFalse(pi.warm_pitch_clean(cold, R))
        self.assertFalse(pi.reactivation_pitch_clean(cold, R))

    def test_no_role_no_line(self):
        for fn in (pi.warm_pitch_instruction, pi.warm_pitch_text, pi.reactivation_pitch_instruction,
                   pi.reactivation_pitch_text, pi.warm_denial_instruction, pi.warm_denial_text):
            self.assertIsNone(fn(""))
            self.assertIsNone(fn(None))


class TestInstructions(unittest.TestCase):
    ROLE = "Sales Program Advisor"

    def test_warm_and_reactivation_instruction_bytes(self):
        pins = {
            "warm_pitch_instruction": (pi.warm_pitch_instruction(self.ROLE), "c7ba9dee1f58"),
            "reactivation_pitch_instruction": (pi.reactivation_pitch_instruction(self.ROLE), "7f58bb293357"),
            "warm_denial_instruction": (pi.warm_denial_instruction(self.ROLE), "9dc0b0b2c23b"),
            "WARM_RULE": (pi.WARM_RULE, "d0473899ca4f"),
            "REACTIVATION_RULE": (pi.REACTIVATION_RULE, "764c99fb70b7"),
            "WARM_ANSWER_INSTRUCTION": (pi.WARM_ANSWER_INSTRUCTION, "5e35c1922f41"),
            "REACTIVATION_ANSWER_INSTRUCTION": (pi.REACTIVATION_ANSWER_INSTRUCTION, "0f3d7b37cc2c"),
        }
        for name, (text, sha) in pins.items():
            with self.subTest(name=name):
                self.assertEqual(_sha12(text), sha)

    def test_warm_pitch_instruction_content(self):
        text = pi.warm_pitch_instruction(self.ROLE)
        for must in ('"Sales Program Advisor" role at Interview Kickstart', "word for word",
                     "thank them for applying for it", "whether they are still interested in taking this further",
                     "Do NOT greet them again", "Exactly one question, and it is the last thing you say", pi.WARM_RULE):
            self.assertIn(must, text)
        self.assertNotIn(pi.SOURCE_NEUTRAL_RULE, text)

    def test_reactivation_pitch_instruction_content(self):
        text = pi.reactivation_pitch_instruction(self.ROLE)
        for must in ("Interview Kickstart was in touch with them earlier about an opportunity",
                     "this role has opened up again", "whether they would be interested in being considered",
                     pi.REACTIVATION_RULE):
            self.assertIn(must, text)
        # K1: the cold rule's "do not say how their profile reached the team" is not appended.
        self.assertNotIn(pi.SOURCE_NEUTRAL_RULE, text)
        self.assertNotIn("profile has been with", text)

    def test_reactivation_rule_states_the_allowed_and_the_forbidden(self):
        rule = pi.REACTIVATION_RULE
        for must in ("was in touch with them earlier about an opportunity", "this role has opened up again",
                     "never say or guess when that was, which role it was, how far they got, whether they were "
                     "interviewed, or how or why it ended", "never say you spoke to them or called them before",
                     "never name a website, a database or a person", "do not say they applied unless they say it first"):
            self.assertIn(must, rule)

    def test_every_type_turn_carries_its_rule_once(self):
        for texts in (pi.WARM_TEXTS, pi.REACTIVATION_TEXTS):
            for name in ("answer_instruction", "decide_instruction", "reask_instruction", "clarify_instruction",
                         "clarify_reask_instruction", "declined_close_instruction"):
                body = getattr(texts, name)
                with self.subTest(opener=texts.opener, name=name):
                    self.assertEqual(body.count(texts.rule), 1)
                    self.assertNotIn(pi.SOURCE_NEUTRAL_RULE, body)
            self.assertEqual(texts.yes_rider().count(texts.rule), 1)

    def test_answer_turns(self):
        self.assertIn("following up on their application for this role", pi.WARM_ANSWER_INSTRUCTION)
        self.assertIn("whether they are still interested in taking this further", pi.WARM_ANSWER_INSTRUCTION)
        r = pi.REACTIVATION_ANSWER_INSTRUCTION
        for must in ("which role it was before, what happened last time, or why you are calling again",
                     "Interview Kickstart was in touch with them earlier about an opportunity",
                     "you don't have the details of the earlier contact",
                     "whether they would like to be considered for this role"):
            self.assertIn(must, r)

    def test_fixed_lines(self):
        # The owner's exact words (2026-12-17).
        self.assertEqual(pi.warm_pitch_text("X"), "Thanks for your interest in the X role at Interview Kickstart. "
                         "I'm calling to take your application forward. Is this still something you'd like to explore?")
        self.assertEqual(pi.reactivation_pitch_text("X"), "Just to confirm, this is about the X role at Interview "
                         "Kickstart. We were in touch with you earlier about an opportunity with us, and this role has "
                         "opened up again, so I wanted to check: would you be interested in being considered for it?")
        self.assertEqual(pi.WARM_DECISION_FALLBACK_TEXT, "Are you still interested in taking this further?")
        self.assertEqual(pi.WARM_SILENCE_NUDGE_TEXT, "Are you still there? Are you still interested in taking this further?")
        self.assertEqual(pi.REACTIVATION_DECISION_FALLBACK_TEXT, "Would you like to be considered for this role?")
        self.assertEqual(pi.REACTIVATION_SILENCE_NUDGE_TEXT,
                         "Are you still there? Would you like to be considered for this role?")

    def test_reactivation_lines_carry_no_source_claim(self):
        for line in (pi.reactivation_pitch_text(self.ROLE), pi.REACTIVATION_DECISION_FALLBACK_TEXT,
                     pi.REACTIVATION_SILENCE_NUDGE_TEXT):
            self.assertFalse(pi.has_source_claim(line))
            self.assertFalse(pi.has_history_claim(line, self.ROLE))
        # the warm correction after "I didn't apply" claims no source either
        self.assertFalse(pi.has_source_claim(pi.warm_denial_text(self.ROLE)))


DENIES = [
    "I never applied", "I didn't apply for this", "I have not applied anywhere", "maine apply nahi kiya",
    "apply nahi kiya tha", "no application from my side", "I did not apply.", "I didn't apply anywhere",
    "Never applied for any job.", "I haven't applied", "I have never applied", "maine koi apply nahi kiya",
    "maine apply hi nahi kiya", "apply to nahi kiya tha", "maine kabhi apply nahi kiya",
    "I never applied to Interview Kickstart", "No, I didn't apply.", "I didn't send any application",
    "There was no application.", "humne apply nahi kiya", "I never put in an application",
    "I did not submit any application", "Sorry, I hadn't applied for this", "I didn’t apply", "I never even applied",
    "Wait, I didn't apply for anything.",
    # review round 1 (B1): soft denials
    "Sorry, I don't think I applied", "I don't think I ever applied for this", "I don't remember applying",
    "I don't recall applying to Interview Kickstart", "I have not applied", "not applied anywhere",
    "applied? no, I didn't", "no I didn't apply", "when did I apply? I never did",
]
NOT_DENIES = [
    "yes I applied", "I applied last week", "I have applied", "I applied through Naukri",
    "I haven't applied anywhere else", "I did apply", "not sure when I applied", "I applied a while back",
    "Yes, I had applied", "I think I applied", "I applied for many jobs", "maine apply kiya tha",
    "haan apply kiya tha", "application bheji thi", "I sent my resume", "I did send an application",
    "I remember applying", "applied last month, yes", "I had applied earlier",
    "not interested, I applied elsewhere", "I can't remember if I applied", "apply kar diya tha",
    "I never got a reply after I applied", "I have applied to other companies too", "I'm not applying anywhere now",
    "Not applied anywhere else yet, but yes", "Yes, interested.",
    # review round 1 (B1): must still not fire
    "I have not applied to other companies yet", "which role did I apply for?", "when did I apply?",
    "I applied but I got another offer", "I'm not interested", "no",
]


class TestDeniesApplying(unittest.TestCase):
    def test_denies_applying_table(self):
        self.assertGreaterEqual(len(DENIES), 25)
        self.assertGreaterEqual(len(NOT_DENIES), 25)
        for text in DENIES:
            with self.subTest(denies=text):
                self.assertTrue(pi.denies_applying(text))
        for text in NOT_DENIES:
            with self.subTest(not_denies=text):
                self.assertFalse(pi.denies_applying(text))

    def test_denial_with_explicit_no_reads_not_interested(self):
        self.assertTrue(pi.denies_applying("I never applied, not interested."))
        self.assertEqual(pi.deterministic_reading("I never applied, not interested."), pi.NOT_INTERESTED)


class TestCallSummary(unittest.TestCase):
    def test_cold_and_none_are_call_summary_exactly(self):
        for ret, avail in itertools.product((False, True), (False, True)):
            self.assertEqual(pi.opener_call_summary(opener="cold", interest_return=ret, consent_availability=avail),
                             pi.call_summary(interest_on=True, interest_return=ret, consent_availability=avail))
            self.assertEqual(pi.opener_call_summary(opener=None, interest_return=ret, consent_availability=avail),
                             pi.call_summary(interest_on=False, interest_return=ret, consent_availability=avail))

    def test_warm_and_reactivation_name_the_type_in_schema(self):
        self.assertEqual(pi.opener_call_summary(opener="warm", interest_return=False, consent_availability=True)["schema"],
                         "pitch_warm")
        self.assertEqual(pi.opener_call_summary(opener="reactivation", interest_return=True,
                                                consent_availability=False)["schema"], "return_check_reactivation")
        import observability
        for value in ("pitch_warm", "return_check_warm", "pitch_reactivation", "return_check_reactivation"):
            self.assertTrue(observability._SAFE_IDENT_RE.match(value))


if __name__ == "__main__":
    unittest.main()
