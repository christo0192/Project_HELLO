"""S07 narrow essential-answer repair (pay, notice). Synthetic, no providers.

Drives the real native coordinator on the S12 virtual clock with in-memory
fakes and synthetic candidate lines (no real transcript text). OFF traces keep
the baseline defect (an unrelated sentence to the notice ask is committed as
its answer); ON assertions are separate. Every coordinator schedule also
proves master-OFF/child-ON, prerequisite-OFF and child-OFF equal baseline.
"""
from __future__ import annotations

import asyncio
from dataclasses import FrozenInstanceError
import functools
import json
import os
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import patch

from tests.test_m036_repeat_presence import _S06Coordinator
from tests.test_phone_gate import _FakeSpeech, _default_state, _make_native_coordinator
from tests import test_phone_overlap_merge as overlap_tests
import agent as agent_mod
import phone_m036_bundle
import phone

FLAG = "PHONE_ESSENTIAL_ANSWER_REPAIR"
S06 = "PHONE_REPEAT_PRESENCE_REPAIR"
#: Bundle review A (minor): every M036 child pinned OFF unless the arm says
#: otherwise, so an arm never inherits children from the ambient environment
#: (an all-children-ON run then still compares like with like).
#: M036 S13: these suites pin the fixed follow-up wording (the rollback value);
#: model-worded follow-ups are covered by tests.test_m036_followup_wording_flow.
_M036_BASE = {**{name: "off" for name in phone_m036_bundle.CHILD_NAMES},
              "PHONE_FOLLOWUP_WORDING": "fixed"}
ON = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", S06: "on", FLAG: "on"}
OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", S06: "off", FLAG: "off"}
MASTER_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", S06: "on", FLAG: "on"}
PREREQ_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", S06: "off", FLAG: "on"}
CHILD_OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "on", S06: "on", FLAG: "off"}

NOTICE_Q = "What is your notice period?"
CURRENT_Q = "What is your current fixed annual CTC?"
EXPECTED_Q = "What is your expected annual CTC?"
OFFICE_Q = "Tell me about your recent role."
#: The production notice ask is usually compound (notice + a start date).
NOTICE_COMPOUND_Q = (
    "What is your notice period, and would you be able to start by November 10th?"
)
UNRELATED = "I really enjoy cooking Italian food with my family on weekends."
GARBLE = "Purple elephant dancing slowly across the green river bank."
NOTICE_LINE = (phone.PHONE_ESSENTIAL_REPAIR_LEAD + " " + phone.PHONE_ESSENTIAL_NOTICE_ASK)

#: >= 20 separately labelled recoverable challenge cases (synthetic): a
#: clearly unrelated or garbled full sentence to a delivered essential ask.
CHALLENGE = (
    (NOTICE_Q, UNRELATED, "Thirty days."),
    (NOTICE_Q, GARBLE, "Two months."),
    (NOTICE_Q, "My cat jumped on the table and broke the glass vase yesterday.", "Immediately."),
    (NOTICE_Q, "The red bus went past the temple near the river quickly.", "Fifteen days."),
    (NOTICE_Q, "We visited the zoo and saw a very large tiger there.", "One month."),
    (NOTICE_Q, "Blue chairs were stacked beside the garden gate this morning.", "Sixty days."),
    (NOTICE_Q, "Mango season is the best part of summer for everyone.", "Ninety days."),
    (NOTICE_Q, "The festival lights looked beautiful across the whole street.", "Thirty days."),
    (NOTICE_Q, "Pigeons flew over the old bridge while the rain started.", "Two weeks."),
    (NOTICE_Q, "My nephew loves playing football with his school friends.", "One month."),
    (CURRENT_Q, UNRELATED, "My current fixed CTC is 6 lakhs."),
    (CURRENT_Q, GARBLE, "Current CTC is 4.5 LPA."),
    (CURRENT_Q, "The train was late so everybody waited on the platform.", "Current is 8 lakhs."),
    (CURRENT_Q, "Grandmother made sweet laddoos for the whole family.", "Current is 5 lakhs."),
    (CURRENT_Q, "Yellow kites were flying high over the terrace roof.", "Current is 3 lakhs."),
    (CURRENT_Q, "The library was quiet and smelled of fresh paper.", "Current is 7 lakhs."),
    (EXPECTED_Q, UNRELATED, "Expected is 9 lakhs."),
    (EXPECTED_Q, GARBLE, "Expected is 12 lakhs."),
    (EXPECTED_Q, "The cricket ground was muddy after the heavy rain.", "Expected is 10 lakhs."),
    (EXPECTED_Q, "Noisy parrots sat on the electric wire outside.", "Expected is 11 lakhs."),
    (EXPECTED_Q, "Our neighbour painted the gate a bright green colour.", "Expected is 6 lakhs."),
)

#: Curated controls: valid short answers, partials, declines, questions,
#: continuations and audit-signal numbers. ZERO repairs allowed.
CONTROLS = (
    (NOTICE_Q, "Thirty days."),
    (NOTICE_Q, "Immediately."),
    (NOTICE_Q, "Negotiable."),
    (NOTICE_Q, "I am not currently employed."),
    (NOTICE_Q, "I'm a fresher."),
    (NOTICE_Q, "It depends on the offer."),
    (NOTICE_Q, "Around two months but can you tell me about the shift timings?"),
    (NOTICE_Q, "What do you mean by notice period?"),
    (NOTICE_Q, "I'd rather not say."),
    (NOTICE_Q, "so basically what happened was"),
    (NOTICE_Q, "Like I said earlier, the same as before."),
    (NOTICE_Q, "Sorry I was driving, give me one second please."),
    (NOTICE_Q, "I am in a meeting right now, can you call later?"),
    (NOTICE_Q, "Yes"),
    (NOTICE_Q, "Teen mahine ka notice hai."),
    (NOTICE_Q, "My mother is calling me from the kitchen right now."),
    (NOTICE_Q, "Hello"),
    (NOTICE_Q, "Repeat the question again"),
    (NOTICE_Q, "1:30"),
    (NOTICE_Q, ""),
    (CURRENT_Q, "Zero variable."),
    (CURRENT_Q, "Twelve lakhs fixed."),
    (CURRENT_Q, "980 lakhs"),
    (CURRENT_Q, "Two crore per annum, all fixed."),
    (CURRENT_Q, "fixed 6"),
    (CURRENT_Q, "One lakh per month."),
    (CURRENT_Q, "Between ten and twelve lakhs a year."),
    (CURRENT_Q, "Current is twelve lakhs, expected I will tell later."),
    (CURRENT_Q, "If I tell you my CTC, will you share the band?"),
    (CURRENT_Q, "As per company standards."),
    (CURRENT_Q, "Same as current."),
    (CURRENT_Q, "I am not working right now, I was a student."),
    (CURRENT_Q, "My salary is confidential, sorry."),
    (EXPECTED_Q, "Negotiable, open to discussion."),
    (EXPECTED_Q, "Thirty percent hike on current."),
    (EXPECTED_Q, "Expected is 50 LPA. Is that okay?"),
    (OFFICE_Q, UNRELATED),  # not an essential ask: never repaired here
    # Review finding 1 (all synthetic): dates, part answers to the compound
    # ask, stances, not employed, an explicit decline, romanised Hindi and
    # non-Latin script. Each was repaired before the predicate was tightened.
    (NOTICE_Q, "Mid December I can come on board."),
    (NOTICE_Q, "I can come over by the fifteenth of December."),
    (NOTICE_Q, "By December end I'll be free."),
    (NOTICE_COMPOUND_Q, "That works for me perfectly."),
    (NOTICE_COMPOUND_Q, "That should be manageable for me."),
    (NOTICE_COMPOUND_Q, "It should not be a problem at all for me."),
    (EXPECTED_Q, "I leave it to you people, whatever you feel is right."),
    (EXPECTED_Q, "I am looking for a good jump this time."),
    (NOTICE_Q, "I have to give them a heads up of about a fortnight."),
    (CURRENT_Q, "Actually I'm doing my graduation right now."),
    (CURRENT_Q, "Right now I am preparing for UPSC exams."),
    (CURRENT_Q, "I'm a housewife, I was taking care of my kids."),
    (EXPECTED_Q, "Let us skip this part please."),
    (NOTICE_Q, "Mujhe teen hafte ka time chahiye sir."),
    (NOTICE_Q, "Main kal se aa sakta hoon."),
    (NOTICE_Q, "Mere ko ek do hafte lagenge."),
    (EXPECTED_Q, "Jo aap log de sakte ho wo theek hai."),
    (EXPECTED_Q, "Market ke hisaab se dekh lenge."),
    (EXPECTED_Q, "Going by what the market trend says."),
    (NOTICE_Q, "Houdu, adu sari ide, nodona."),
    (NOTICE_Q, "ನನಗೆ ಮೂವತ್ತು ದಿನ ಬೇಕು"),
    (NOTICE_Q, "The red bus went past the temple near the river दिन"),
)

#: A representative synthetic paraphrase bank of VALID answers, stances,
#: deferrals and declines (fresh wording, no transcript text): zero repairs.
PARAPHRASES = (
    (NOTICE_Q, "I will need around a month to wrap things up here."),
    (NOTICE_Q, "My manager has to approve my release first."),
    (NOTICE_Q, "I can join from the first week of January."),
    (NOTICE_Q, "Whenever you want me I can be there."),
    (NOTICE_Q, "I am already relieved from my last company."),
    (NOTICE_Q, "I'll be done with my current project by next Friday."),
    (NOTICE_Q, "They usually ask us to serve the full term."),
    (NOTICE_Q, "My last working day is already decided."),
    (NOTICE_Q, "Kal se bhi join kar sakta hoon sir."),
    (NOTICE_Q, "Do hafte ka notice period hai mera."),
    (NOTICE_Q, "My relieving letter will come after the handover."),
    (NOTICE_Q, "I am serving the last few days at my office."),
    (CURRENT_Q, "I'm getting around six and a half."),
    (CURRENT_Q, "I take home roughly forty five thousand."),
    (CURRENT_Q, "I don't have any fixed income at the moment."),
    (CURRENT_Q, "I was doing my masters until last semester."),
    (CURRENT_Q, "I recently completed my engineering and am looking for my first role."),
    (CURRENT_Q, "Main abhi padhai kar raha hoon."),
    (CURRENT_Q, "I was not drawing anything since I left last year."),
    (CURRENT_Q, "I am a full time mother since my daughter was born."),
    (EXPECTED_Q, "I want something better than what I get now."),
    (EXPECTED_Q, "Whatever the company is offering is okay with me."),
    (EXPECTED_Q, "I'd like a reasonable increase over my present package."),
    (EXPECTED_Q, "Jitna aap log dete ho utna chalega."),
    (EXPECTED_Q, "I'd prefer not to get into the numbers right now."),
    (EXPECTED_Q, "Let's talk about that when we meet in person."),
    (EXPECTED_Q, "Honestly I haven't thought about it yet."),
    (EXPECTED_Q, "I will go with whatever is standard for this role."),
    (EXPECTED_Q, "My family decides these things, not me."),
    (EXPECTED_Q, "I am open to whatever you offer."),
    (EXPECTED_Q, "I need to check with my family first."),
    (EXPECTED_Q, "I am not sure about that right now."),
    (EXPECTED_Q, "I would leave that decision to the hiring team."),
    (EXPECTED_Q, "Anything above my last drawn will be great."),
)


class TestEssentialRepairLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_essential_repair"}


class TestFlagsAndWiring(unittest.TestCase):
    def test_literal_flags_require_master_child_and_prerequisite(self):
        values = (None, "", "off", "false", "1", "invalid", "ON", " on ")
        for master in values:
            for child in values:
                for prereq in (None, "off", " On "):
                    with self.subTest(master=master, child=child, prereq=prereq), \
                            patch.dict(os.environ, {}, clear=True):
                        for name, value in (("PHONE_M036_BUNDLE", master), (FLAG, child),
                                            (S06, prereq)):
                            if value is not None:
                                os.environ[name] = value
                        on = {"ON", " on ", " On "}
                        self.assertEqual(
                            phone.phone_essential_answer_repair_enabled(),
                            master in on and child in on and prereq in on,
                        )

    def test_literal_reads_are_scanner_visible(self):
        source = Path(phone.__file__).read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_ESSENTIAL_ANSWER_REPAIR")', source)
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)  # M036 S11: the one master reader
        self.assertIn('os.getenv("PHONE_M036_BUNDLE")',
                      Path(phone.__file__).with_name("phone_m036_bundle.py").read_text(encoding="utf-8"))
        self.assertIn('os.getenv("PHONE_REPEAT_PRESENCE_REPAIR")', source)

    def test_voice_only_dark_wiring(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        schema = json.loads((root / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][FLAG],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(FLAG, schema["components"]["api"]["variables"])
        self.assertIn(FLAG + "=off", (worker / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(FLAG + ' = "off"', (worker / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(FLAG, (worker / "fly.toml").read_text(encoding="utf-8"))
        api_example = root / "app/api/.env.example"
        if api_example.exists():
            self.assertNotIn(FLAG, api_example.read_text(encoding="utf-8"))

    def test_browser_and_r1_isolation(self):
        worker = Path(__file__).resolve().parents[1]
        for name in ("prompting.py", "r1_session.py", "main.py"):
            path = worker / name
            if path.exists():
                text = path.read_text(encoding="utf-8")
                self.assertNotIn(FLAG, text, name)
                self.assertNotIn("phone_essential_repair", text, name)

    def test_copy_is_not_legal_wording_and_has_no_numbers(self):
        for text in (phone.PHONE_ESSENTIAL_REPAIR_LEAD, phone.PHONE_ESSENTIAL_NOTICE_ASK,
                     phone.PHONE_ESSENTIAL_CORRECTION_LEAD,
                     phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK,
                     agent_mod.PHONE_ESSENTIAL_REPAIR_INSTRUCTION,
                     agent_mod.PHONE_ESSENTIAL_REPAIR_CONTROL):
            self.assertNotRegex(text.lower(), r"record|consent|opt[- ]?out|appeal|jurisdiction")
            self.assertNotRegex(text, r"\d")
        for value in (phone.PHONE_OPT_OUT_TEXT, phone.PHONE_CANDIDATE_END_TEXT):
            self.assertNotIn(phone.PHONE_ESSENTIAL_REPAIR_LEAD, value)

    def test_budget_constants_have_one_source(self):
        self.assertEqual((phone.PHONE_SPONTANEOUS_PROBES_PER_KEY,
                          phone.PHONE_SPONTANEOUS_PROBES_PER_CALL,
                          phone.PHONE_ESSENTIAL_REPAIRS_PER_CALL), (1, 3, 2))
        with patch.dict(os.environ, {"PHONE_ANSWER_GATE_MAX_REASKS": ""}):
            self.assertEqual(phone.phone_answer_gate_max_reasks(), 2, "answer cap 2 not lowered")


class TestPredicate(unittest.TestCase):
    def test_challenge_cases_match_with_the_right_kind(self):
        self.assertGreaterEqual(len(CHALLENGE), 20)
        for objective, reply, _ in CHALLENGE:
            with self.subTest(reply=reply):
                expected = "notice" if objective == NOTICE_Q else "compensation"
                self.assertEqual(phone.phone_essential_repair_kind(objective, reply), expected)

    def test_controls_never_match(self):
        for objective, reply in CONTROLS:
            with self.subTest(objective=objective, reply=reply):
                self.assertIsNone(phone.phone_essential_repair_kind(objective, reply))
        self.assertIsNone(phone.phone_essential_repair_kind(NOTICE_Q, None))

    def test_the_inherited_topic_relation_alone_is_not_the_trigger(self):
        # These read "unrelated" in the inherited dimensions but are valid.
        for reply in ("Negotiable.", "Zero variable.", "I am not currently employed.",
                      "It depends.", "Yes", "I'm a fresher."):
            with self.subTest(reply=reply):
                dims = phone.phone_turn_dimensions(NOTICE_Q, None, reply)
                self.assertEqual(dims["topic_relation"], "unrelated")
                self.assertIsNone(phone.phone_essential_repair_kind(NOTICE_Q, reply))

    def test_paraphrase_bank_never_matches(self):
        fired = [(o, r) for o, r in PARAPHRASES if phone.phone_essential_repair_kind(o, r)]
        self.assertEqual(fired, [])
        self.assertGreaterEqual(len(PARAPHRASES), 30)

    def test_compound_notice_ask_is_a_notice_objective(self):
        self.assertEqual(phone.phone_essential_objective_kind(NOTICE_COMPOUND_Q), "notice")
        self.assertEqual(phone.phone_essential_repair_kind(NOTICE_COMPOUND_Q, UNRELATED),
                         "notice")

    def test_each_structural_guard_bites(self):
        # Each guard is the ONLY thing stopping its probe: removing it (patched
        # out) makes the probe a repair, so a regression cannot hide.
        probes = (
            ("_ESSENTIAL_ANAPHORIC_OPENERS", frozenset(),
             "It should not be a problem at all for me."),
            ("PHONE_ESSENTIAL_MIN_TOKENS", 5, "Purple elephants dance on green rivers."),
        )
        for name, disabled, reply in probes:
            with self.subTest(guard=name):
                self.assertIsNone(phone.phone_essential_repair_kind(NOTICE_COMPOUND_Q, reply))
                with patch.object(phone, name, disabled):
                    self.assertEqual(
                        phone.phone_essential_repair_kind(NOTICE_COMPOUND_Q, reply), "notice")
        mixed = "The red bus went past the temple near the river दिन"
        self.assertIsNone(phone.phone_essential_repair_kind(NOTICE_Q, mixed))
        self.assertEqual(phone.phone_essential_repair_kind(
            NOTICE_Q, "The red bus went past the temple near the river"), "notice")
        for word in ("market", "december", "fortnight", "graduation", "skip", "aap",
                     "hafte", "you", "works"):
            with self.subTest(word=word):
                self.assertIn(word, phone._ESSENTIAL_ABSTAIN_WORDS)
        self.assertEqual(phone.PHONE_ESSENTIAL_MIN_TOKENS, 7)

    def test_predicate_ignores_environment(self):
        with patch.dict(os.environ, OFF):
            off = [phone.phone_essential_repair_kind(o, r) for o, r, _ in CHALLENGE]
        with patch.dict(os.environ, ON):
            on = [phone.phone_essential_repair_kind(o, r) for o, r, _ in CHALLENGE]
        self.assertEqual(off, on)

    def test_repair_line_asks_only_the_authorized_detail(self):
        notice = phone.PhonePlanQuestion("k", NOTICE_Q, True, None).spoken_text
        self.assertEqual(phone.phone_essential_repair_line("notice", notice), NOTICE_LINE)
        join = phone.PhonePlanQuestion("k", "How soon can you join if selected?", True, None)
        self.assertEqual(phone.phone_essential_repair_line("notice", join.spoken_text),
                         phone.PHONE_ESSENTIAL_REPAIR_LEAD + " " + join.spoken_text)
        pay = phone.PhonePlanQuestion("k", CURRENT_Q, True, None).spoken_text
        line = phone.phone_essential_repair_line("compensation", pay)
        self.assertEqual(line, phone.PHONE_ESSENTIAL_REPAIR_LEAD + " " + pay)
        for value in (NOTICE_LINE, line):
            self.assertNotRegex(value, r"\d", "never a guessed number")
            self.assertTrue(phone.phone_generated_objective_covered(
                value, notice if value == NOTICE_LINE else pay))


#: Lane D (simulator real_correction, provider mode, both arms): after the
#: notice question the candidate corrected the PREVIOUS answer. The bot took
#: the correction as the notice answer, the real notice answer then landed
#: in Q&A. Synthetic corrections of an earlier answer, to an essential ask:
#: (objective, previous answer or None, reply). Final review finding 1: the
#: correction must be TIED to an earlier answer, by a number next to an
#: experience unit or by a content word shared with the previous answer.
SELF_CORRECTIONS = (
    (NOTICE_Q, None, "Sorry, correction: five years, not six."),
    (NOTICE_Q, None, "Correction: five years."),
    (NOTICE_Q, None, "Sorry, I meant five years in operations, not six."),
    (NOTICE_Q, None, "I misspoke, it was five years of experience."),
    (NOTICE_Q, None, "Let me correct that, 5 years not 6."),
    (NOTICE_Q, None, "Sorry, I said earlier six years, I meant five years."),
    (CURRENT_Q, None, "Sorry, correction: five years, not six."),
    (CURRENT_Q, None, "Correction: 12 years, not 10."),
    (EXPECTED_Q, "I led a team of ten people.", "Correction, I led a team of eight, not ten."),
)
#: The previous answer every reviewer probe below follows.
PREVIOUS_ROLE_ANSWER = "I worked in operations for six years."
#: Final review finding 1 (probe C:\tmp\m036\fixloop\D\review\s07_probe.py):
#: real notice / pay answers, refusals and bare markers that carry a
#: correction word. None of them may take the correction branch, and the
#: whole predicate must stay what it was before lane D (None for each).
NOT_A_CORRECTION_OF_AN_EARLIER_ANSWER = (
    (NOTICE_Q, "Sorry, I meant I am not working right now."),
    (NOTICE_Q, "What I meant earlier is I'm currently unemployed."),
    (NOTICE_Q, "Sorry, I meant I'm a fresher."),
    (NOTICE_Q, "I meant ASAP."),
    (NOTICE_Q, "Sorry I meant two."),
    (NOTICE_Q, "I meant I'm on the bench, I can come anytime."),
    (NOTICE_Q, "Correction, I'm currently free."),
    (NOTICE_Q, "Sorry, I meant I can't say."),
    (NOTICE_Q, "I made a mistake, I don't want to continue this call."),
    (NOTICE_Q, "I made a mistake applying for this role."),
    (NOTICE_Q, "Sorry, I meant to say, I'm already serving notice."),
    (NOTICE_Q, "I misspoke, it's negotiable."),
    (NOTICE_Q, "Correction, my last working day is the fifteenth."),
    (NOTICE_Q, "Sorry, correction, five years. And my notice is thirty days."),
    (NOTICE_Q, "Sorry, I meant I worked in sales, I can join now."),
    (CURRENT_Q, "Sorry, I meant twelve."),
    (CURRENT_Q, "Sorry I meant 12."),
    (CURRENT_Q, "Correction, it is twelve L."),
    (CURRENT_Q, "I meant I'm not comfortable sharing that."),
    (CURRENT_Q, "I meant I'm a fresher, so nothing yet."),
    (CURRENT_Q, "Sorry, I meant six."),
    (EXPECTED_Q, "I meant whatever is the market standard."),
    (EXPECTED_Q, "Sorry I meant as per company norms."),
    (EXPECTED_Q, "Correction, I led a team of eight, not ten."),
    # Bare markers: the corrected content is in another final (split final).
    (NOTICE_Q, "Sorry, correction:"),
    (NOTICE_Q, "Correction."),
    (NOTICE_Q, "I meant"),
    (NOTICE_Q, "Sorry, I meant..."),
    (NOTICE_Q, "I misspoke."),
    (NOTICE_Q, "Let me correct that."),
    (CURRENT_Q, "Sorry, correction:"),
)
#: Corrections that DO carry the essential topic, or are otherwise not a
#: correction of an earlier answer: never this branch.
SELF_CORRECTION_CONTROLS = (
    (NOTICE_Q, "Correction, my notice is two months, not one."),
    (NOTICE_Q, "Sorry, correction: thirty days, not sixty."),
    (NOTICE_Q, "Correction, I can join in fifteen days."),
    (NOTICE_Q, "Correction: 30, not 60."),
    (NOTICE_Q, "Correction, what do you mean by notice?"),
    (NOTICE_Q, "Five years, not six."),
    (NOTICE_Q, "Actually I am not working right now."),
    (CURRENT_Q, "Correction, my CTC is six lakhs, not five."),
    (CURRENT_Q, "Correction: 6, not 5."),
    (CURRENT_Q, "Sorry, I meant twelve lakhs fixed."),
    (EXPECTED_Q, "Correction, expected is ten lakhs."),
    (OFFICE_Q, "Sorry, correction: five years, not six."),
)


class TestSelfCorrectionOfThePreviousAnswer(unittest.TestCase):
    def test_corrections_of_an_earlier_answer_are_essential_repairs(self):
        for objective, previous, reply in SELF_CORRECTIONS:
            with self.subTest(reply=reply, objective=objective):
                expected = "notice" if objective == NOTICE_Q else "compensation"
                self.assertEqual(phone.phone_essential_self_correction(
                    objective, reply, previous_answer=previous), expected)
                self.assertEqual(phone.phone_essential_repair_kind(
                    objective, reply, previous_answer=previous), expected)
                # The previous answer the agent knows may be the role answer.
                if previous is None:
                    self.assertEqual(phone.phone_essential_self_correction(
                        objective, reply, previous_answer=PREVIOUS_ROLE_ANSWER), expected)

    def test_answers_refusals_and_bare_markers_never_take_this_branch(self):
        """Final review finding 1: a correction word alone never fires; the
        whole predicate stays exactly as before lane D (None)."""
        for objective, reply in NOT_A_CORRECTION_OF_AN_EARLIER_ANSWER:
            for previous in (PREVIOUS_ROLE_ANSWER, None):
                with self.subTest(reply=reply, objective=objective, previous=previous):
                    self.assertIsNone(phone.phone_essential_self_correction(
                        objective, reply, previous_answer=previous))
                    self.assertIsNone(phone.phone_essential_repair_kind(
                        objective, reply, previous_answer=previous))

    def test_a_shared_word_ties_only_when_it_is_not_an_answer_word(self):
        previous = "I am working in operations right now."
        # "working" / "now" are shared but could be a notice answer: never a tie.
        self.assertIsNone(phone.phone_essential_self_correction(
            NOTICE_Q, "Sorry, I meant I am not working right now.", previous_answer=previous))
        # A shared value alone ("twelve") is no tie either.
        self.assertIsNone(phone.phone_essential_self_correction(
            CURRENT_Q, "Sorry, I meant twelve.", previous_answer="I have twelve years in sales."))
        # A shared non-answer content word ("team") is.
        self.assertEqual(phone.phone_essential_self_correction(
            EXPECTED_Q, "Correction, I led a team of eight, not ten.",
            previous_answer="I led a team of ten people."), "compensation")

    def test_topic_bearing_or_non_correction_replies_never_take_this_branch(self):
        for objective, reply in SELF_CORRECTION_CONTROLS:
            with self.subTest(reply=reply, objective=objective):
                self.assertIsNone(phone.phone_essential_self_correction(objective, reply))
        for objective, reply in CONTROLS + PARAPHRASES:
            with self.subTest(control=reply):
                self.assertIsNone(phone.phone_essential_self_correction(objective, reply))

    def test_the_correction_line_thanks_and_asks_only_the_authorized_detail(self):
        notice = phone.PhonePlanQuestion("k", NOTICE_Q, True, None).spoken_text
        line = phone.phone_essential_repair_line("notice", notice, correction=True)
        # Final review finding 7: the candidate never gave a notice period,
        # so the correction line asks plainly, never "once more".
        self.assertEqual(line, phone.PHONE_ESSENTIAL_CORRECTION_LEAD + " "
                         + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)
        self.assertNotIn("once more", line)
        self.assertNotIn("again", line)
        self.assertNotRegex(line, r"\d")
        self.assertNotIn("catch", line)
        self.assertTrue(phone.phone_generated_objective_covered(line, notice))
        # The default lead is unchanged.
        self.assertEqual(phone.phone_essential_repair_line("notice", notice), NOTICE_LINE)


class TestArbiterAndLedger(unittest.TestCase):
    base = dict(exchange_id=4, revision=1, question_key="k1")

    def test_essential_rank_and_priority(self):
        d = phone.phone_clarification_decision(**self.base, essential_kind="notice",
                                               essential_budget_available=True)
        self.assertEqual((d.action, d.predicate, d.priority),
                         ("essential_hold", "essential_notice", "narrow_essential_repair"))
        d = phone.phone_clarification_decision(**self.base, essential_kind="compensation")
        self.assertEqual(d.action, "essential_exhausted")
        for higher, expected in (
            (dict(protected="withdrawal"), "defer_protected"),
            (dict(protected="callback"), "defer_protected"),
            (dict(continuation_owned=True), "defer_continuation"),
            (dict(repeat_kind="presence", repeat_budget_available=True), "repeat_hold"),
        ):
            with self.subTest(higher=higher):
                d = phone.phone_clarification_decision(
                    **self.base, essential_kind="notice", essential_budget_available=True,
                    **higher)
                self.assertEqual(d.action, expected)
        self.assertEqual(phone.phone_clarification_decision(**self.base).action, "advance")
        self.assertEqual(phone.phone_clarification_decision(
            **self.base, essential_kind="bogus").action, "advance")
        with self.assertRaises(FrozenInstanceError):
            d.action = "essential_hold"

    def test_ledger_caps_and_idempotency(self):
        ledger = phone.PhoneSpontaneousProbeLedger()
        self.assertTrue(ledger.reserve("e:1:k1", "k1", essential=True))
        self.assertEqual(ledger.check("e:1:k1", "k1", essential=True), "already_reserved")
        self.assertFalse(ledger.reserve("e:1:k1", "k1", essential=True), "no double spend")
        self.assertEqual(ledger.check("e:2:k1", "k1", essential=True), "key_spent")
        self.assertTrue(ledger.reserve("e:3:k2", "k2", essential=True))
        self.assertEqual(ledger.check("e:4:k3", "k3", essential=True), "essential_spent")
        self.assertTrue(ledger.reserve("g:4:k3", "k3", essential=False))
        self.assertEqual(ledger.check("g:5:k4", "k4", essential=False), "call_spent")
        self.assertEqual((ledger.total, ledger.essential_total, ledger.spent_for("k1")), (3, 2, 1))

    def test_ledger_reports_an_action_id_reused_for_another_key(self):
        ledger = phone.PhoneSpontaneousProbeLedger()
        self.assertTrue(ledger.reserve("e:1:k1", "k1", essential=True))
        self.assertEqual(ledger.check("e:1:k1", "k2", essential=True), "action_conflict")
        self.assertFalse(ledger.reserve("e:1:k1", "k2", essential=True))
        self.assertEqual(ledger.total, 1)


class TestTimeAdmission(unittest.TestCase):
    def test_bounds_have_one_source(self):
        self.assertEqual((phone.PHONE_SPONTANEOUS_PROBE_MAX_CONNECTED_SEC,
                          phone.PHONE_SPONTANEOUS_PROBE_EPISODE_MAX_SEC,
                          phone.PHONE_SPONTANEOUS_PROBE_MIN_REMAINING_SEC), (420.0, 45.0, 30.0))

    def test_gate(self):
        gate = phone.phone_spontaneous_probe_time_gate
        self.assertEqual(gate(0.0), "admissible")
        self.assertEqual(gate(419.9, episode_sec=44.9, remaining_sec=30.0), "admissible")
        for value in (None, float("nan"), float("inf"), -1.0, True, "300"):
            with self.subTest(connected=value):
                self.assertEqual(gate(value), "time_unknown")
        self.assertEqual(gate(420.0), "connected_elapsed")
        self.assertEqual(gate(430.0, episode_sec=1.0), "connected_elapsed")
        self.assertEqual(gate(100.0, episode_sec=45.0), "episode_elapsed")
        self.assertEqual(gate(100.0, remaining_sec=29.9), "session_remaining")
        self.assertEqual(gate(100.0, remaining_sec=-5.0), "session_remaining")
        self.assertEqual(gate(100.0, episode_sec=None, remaining_sec=None), "admissible")


class _S07Coordinator(_S06Coordinator):
    QUESTIONS = (("k1", NOTICE_Q), ("k2", CURRENT_Q), ("k3", EXPECTED_Q))
    #: Extra coordinator kwargs (for example the session's answered anchor).
    COORDINATOR_EXTRA: dict = {}

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": key, "text": text, "mandatory": True, "hint": None}
            for key, text in self.QUESTIONS
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                  **self.COORDINATOR_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(0).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def _run_profiles(self, scenario, *, s06_controls=False):
        # With S06 controls in the schedule CHILD_OFF (S06 alone) legitimately
        # differs from baseline; S06's own suite pins that profile.
        baseline = self.run_virtual(scenario, OFF)
        profiles = (MASTER_OFF, PREREQ_OFF) + (() if s06_controls else (CHILD_OFF,))
        for profile in profiles:
            other = self.run_virtual(scenario, profile)
            self.assertEqual(self._comparable(other), self._comparable(baseline), profile)
        return baseline, self.run_virtual(scenario, ON)

    @staticmethod
    def _comparable(result):
        # Decisions are S06 bookkeeping (CHILD_OFF keeps S06 on); everything
        # candidate-facing and durable must equal baseline.
        return {k: v for k, v in result.items() if k not in {"decision", "consumed"}}

    async def run_turns(self, clock, turns, *, seed=None, conflict=False, prompt=None,
                        fragment=None, ledger_seed=()):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            for counter, values in (seed or {}).items():
                getattr(agent, counter).update(values)
            for action_id, key in ledger_seed:
                agent._spontaneous_probe_ledger.reserve(action_id, key, essential=True)
            if conflict:
                agent._conflict_reply_pending["value"] = True
            if prompt is not None:
                hooks["latest_assistant"][0] = prompt
            hooks["assistant_delivery_complete"].set()
            trace = []
            for index, text in enumerate(turns):
                context = await self.turn(hooks, text)
                if fragment is not None and index == fragment[0]:
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].clear()
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_handle"][0] = _FakeSpeech()
                    context = await self.turn(hooks, fragment[1])
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                    "fallback": snapshot.get("fallback"),
                    "objective": agent._generation_objective,
                    "keys": list(client.committed_keys),
                    "answer_reasks": dict(agent._answer_reask_counts),
                })
                self.deliver(hooks, snapshot.get("fallback") or "")
            await asyncio.sleep(.8)
            result = self.snapshot(agent, client, hooks)
            ledger = agent._spontaneous_probe_ledger
            result.update(
                trace=trace,
                outcomes=[row["disposition"] for row in client.boundaries],
                questions=[q.spoken_text for q in state.questions],
                s07=_categories(hooks),
                ledger=(ledger.total, ledger.essential_total),
                decision=agent._clarification_decision[0],
                consumed=list(agent._clarification_consumed),
            )
            return result
        finally:
            await self.close(hooks)

    def case(self, turns, *, s06_controls=False, **kwargs):
        return self._run_profiles(
            lambda clock: self.run_turns(clock, turns, **kwargs), s06_controls=s06_controls)


def _categories(hooks):
    return [
        call.kwargs.get("error_category")
        for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
        if call.kwargs.get("error_type") == "phone_essential_repair"
    ]


class TestEssentialRepairCoordinator(_S07Coordinator):
    def test_owner_scenario_unrelated_notice_then_thirty_days(self):
        off, on = self.case([UNRELATED, "Thirty days."])
        q1, q2 = on["questions"][:2]
        held = on["trace"][0]
        self.assertEqual(held["keys"], [], "nothing commits while the repair is asked")
        self.assertEqual(held["fallback"], NOTICE_LINE)
        self.assertEqual(held["objective"], q1)
        self.assertIn(NOTICE_LINE, held["instructions"])
        self.assertNotIn(q2, held["instructions"])
        self.assertEqual(held["answer_reasks"], {"k1": 1})
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"])
        self.assertIn("Thirty days.", on["boundaries"][0][3][-1][1])
        self.assertEqual(on["trace"][1]["objective"], q2)
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["ledger"], (1, 1))
        # Baseline defect: the unrelated sentence was committed as k1's
        # answer and "Thirty days." was credited to the pay question.
        self.assertEqual(off["keys"], ["k1", "k2"])
        self.assertEqual(off["s07"], [])

    def test_correction_of_the_previous_answer_then_the_notice_answer(self):
        """Lane D: the correction is not taken as the notice answer; the bot
        thanks, asks the notice period once more, and the real answer is
        the one committed for the notice question."""
        correction = "Sorry, correction: five years, not six."
        off, on = self.case([correction, "My notice period is thirty days."])
        held = on["trace"][0]
        self.assertEqual(held["keys"], [], "nothing commits while the repair is asked")
        self.assertEqual(held["fallback"], phone.PHONE_ESSENTIAL_CORRECTION_LEAD + " "
                         + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)
        self.assertEqual(on["keys"], ["k1"])
        self.assertIn("thirty days", on["boundaries"][0][3][-1][1])
        self.assertEqual(on["s07"], ["essential_hold"])
        # Baseline defect, unchanged OFF: the correction is k1's answer and the
        # notice answer is credited to the pay question.
        self.assertEqual(off["keys"], ["k1", "k2"])
        self.assertIn(correction, off["boundaries"][0][3][-1][1])

    def test_repeated_garble_advances_once_honestly(self):
        off, on = self.case([UNRELATED, GARBLE])
        self.assertEqual(on["keys"], ["k1"], "advance exactly once")
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        self.assertIn(GARBLE, on["boundaries"][0][3][-1][1], "raw words preserved")
        self.assertEqual(on["answer_reasks"], {"k1": 1})
        self.assertEqual(on["s07"], ["essential_hold", "essential_exhausted"])
        self.assertEqual(on["ledger"], (1, 1))
        self.assertEqual(on["consumed"][-1].action, "essential_exhausted")
        self.assertEqual(on["trace"][1]["objective"], on["questions"][1])
        self.assertNotIn(NOTICE_LINE, on["trace"][1]["instructions"], "no repeat loop")

    def test_per_call_essential_cap_is_two(self):
        turns = [UNRELATED, "Thirty days.", GARBLE, "Current is 6 lakhs.", UNRELATED]
        off, on = self.case(turns)
        self.assertEqual(on["keys"], ["k1", "k2", "k3"])
        self.assertEqual(on["ledger"], (2, 2))
        self.assertEqual(on["s07"], ["essential_hold", "essential_hold", "essential_exhausted"])
        self.assertEqual(on["outcomes"], ["asked_answered", "asked_answered", "asked_unanswered"])
        self.assertEqual(on["answer_reasks"], {"k1": 1, "k2": 1})
        self.assertIn(UNRELATED, on["boundaries"][2][3][-1][1])

    def test_answer_and_combined_budgets_are_shared(self):
        for seed in ({"_answer_reask_counts": {"k1": 2}},
                     {"_answer_reask_counts": {"k1": 1}, "_ask_drift_reask_counts": {"k1": 2}},
                     {"_interrupted_reask_counts": {"k1": 1},
                      "_answer_reask_counts": {"k1": 1}, "_ask_drift_reask_counts": {"k1": 1}}):
            with self.subTest(seed=seed):
                off, on = self.case([UNRELATED], seed=seed)
                self.assertEqual(on["keys"], ["k1"])
                self.assertEqual(on["outcomes"], ["asked_unanswered"])
                self.assertEqual(on["answer_reasks"], seed["_answer_reask_counts"])
                self.assertEqual(on["ledger"], (0, 0), "no allowance spent without a repair")
                self.assertEqual(on["s07"], ["essential_exhausted"])

    def test_shared_spontaneous_pool_spent_elsewhere(self):
        # Two earlier probes from another key and one general probe leave
        # no essential allowance.
        off, on = self.case([UNRELATED], ledger_seed=(("x:1:k9", "k9"), ("x:2:k8", "k8")))
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["s07"], ["essential_exhausted"])
        self.assertEqual(on["answer_reasks"], {})

    def test_controls_match_baseline_exactly(self):
        # Every control and paraphrase on its own objective: the owed key is
        # reached with valid prior answers, then the control is the reply.
        prefixes = {NOTICE_Q: [], CURRENT_Q: ["Thirty days."],
                    EXPECTED_Q: ["Thirty days.", "Current is 6 lakhs."]}
        default = type(self).QUESTIONS
        ran = 0
        for objective, reply in CONTROLS + PARAPHRASES:
            if not reply or phone.phone_repeat_presence_kind(reply):
                continue
            prefix = prefixes.get(objective)
            if prefix is None:
                self.QUESTIONS, prefix = (("k1", objective), ("k2", CURRENT_Q)), []
            else:
                self.QUESTIONS = default
            with self.subTest(objective=objective, reply=reply):
                off, on = self.case(prefix + [reply])
                for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
                    self.assertEqual(on[key], off[key], key)
                self.assertEqual(on["trace"][-1]["instructions"],
                                 off["trace"][-1]["instructions"])
                self.assertEqual(on["s07"], [])
                self.assertEqual(on["ledger"], (0, 0))
                ran += 1
        self.QUESTIONS = default
        self.assertGreaterEqual(ran, 80)

    def test_pay_controls_match_baseline(self):
        for reply in ("980 lakhs", "Twelve lakhs fixed.", "Zero variable.", "fixed 6",
                      "Current is twelve lakhs, expected I will tell later.",
                      "If I tell you my CTC, will you share the band?"):
            with self.subTest(reply=reply):
                off, on = self.case(["Thirty days.", reply])
                for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
                    self.assertEqual(on[key], off[key], key)
                self.assertEqual(on["s07"], [])

    def test_undelivered_or_drifted_ask_is_not_repaired(self):
        # The latest line never asked the notice question: the delivery gate
        # owns the key and S07 abstains (no repair of an unheard ask).
        off, on = self.case([UNRELATED], prompt="Thanks for sharing that with me.")
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s07"], [])
        self.assertEqual(on["ledger"], (0, 0))

    def test_protected_conflict_keeps_baseline(self):
        off, on = self.case([UNRELATED], conflict=True)
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s07"], [])

    def test_mixed_answer_and_question_keeps_evidence(self):
        reply = "My notice period is thirty days, can you tell me the shift timings?"
        off, on = self.case([reply])
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s07"], [])

    def test_repeat_request_outranks_essential_repair(self):
        off, on = self.case(["Repeat the question again", UNRELATED, "Thirty days."],
                            s06_controls=True)
        self.assertEqual(on["trace"][0]["fallback"], "Of course. " + on["questions"][0])
        self.assertEqual(on["trace"][1]["fallback"], NOTICE_LINE)
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_answered"])

    def test_two_repeats_leave_no_answer_budget_for_a_repair(self):
        off, on = self.case(["Hello", "Hello", UNRELATED], s06_controls=True)
        self.assertEqual(on["answer_reasks"], {"k1": 2})
        self.assertEqual(on["s07"], ["essential_exhausted"])
        self.assertEqual(on["keys"], ["k1"])
        self.assertEqual(on["outcomes"], ["asked_unanswered"])
        self.assertEqual(on["ledger"], (0, 0))

    def test_recoverable_challenge_cases_recover_evidence(self):
        recovered = 0
        for objective, reply, answer in CHALLENGE:
            self.QUESTIONS = (("k1", objective), ("k2", OFFICE_Q))
            result = self.run_virtual(
                lambda clock: self.run_turns(clock, [reply, answer]), ON)
            ok = (
                result["keys"] == ["k1"]
                and result["outcomes"] == ["asked_answered"]
                and answer in result["boundaries"][0][3][-1][1]
                and reply not in result["boundaries"][0][3][-1][1]
                and result["s07"] == ["essential_hold"]
            )
            recovered += ok
        self.assertGreaterEqual(recovered / len(CHALLENGE), 0.9)
        self.assertEqual(recovered, len(CHALLENGE))

    def test_non_essential_question_is_never_repaired(self):
        self.QUESTIONS = (("k1", OFFICE_Q), ("k2", NOTICE_Q))
        off, on = self.case([UNRELATED])
        for key in ("keys", "outcomes", "answer_reasks", "boundaries"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s07"], [])


#: Wall-clock ms used as the latest bot line's anchor in overlap schedules.
_T0_MS = 1_790_000_000_000


class TestCorrectionAfterAnEarlierAnswer(_S07Coordinator):
    """Lane D, provider-mode evidence (real_correction): after S07's repair
    the correction itself reached no boundary (lost from the scored record).
    With S01 on it rides the notice boundary as one carried turn, before the
    real notice answer; the earlier answer's boundary is never rewritten."""

    QUESTIONS = (("k1", OFFICE_Q), ("k2", NOTICE_Q), ("k3", CURRENT_Q))
    S01_ON = dict(ON, PHONE_INTERRUPTED_CREDIT_GUARD="on")

    def test_the_correction_is_kept_as_evidence_on_the_notice_boundary(self):
        first = "I worked in operations for six years."
        correction = "Sorry, correction: five years, not six."
        answer = "My notice period is thirty days."
        scenario = lambda clock: self.run_turns(clock, [first, correction, answer])  # noqa: E731
        on = self.run_virtual(scenario, self.S01_ON)
        self.assertEqual(on["keys"], ["k1", "k2"])
        self.assertEqual(on["s07"], ["essential_hold"])
        k1, k2 = on["boundaries"]
        self.assertEqual([text for speaker, text in k1[3] if speaker == "candidate"], [first])
        self.assertEqual([text for speaker, text in k2[3] if speaker == "candidate"], [correction, answer])
        self.assertEqual(k2[3][-1], ("candidate", answer))
        self.assertEqual(on["outcomes"][1], "asked_answered")
        # S07 alone (S01 off): the repair still happens, no carried turn.
        alone = self.run_virtual(scenario, ON)
        self.assertEqual(alone["keys"], ["k1", "k2"])
        self.assertEqual([text for speaker, text in alone["boundaries"][1][3] if speaker == "candidate"],
                         [answer])


class TestEssentialRepairDeliveryAndTime(_S07Coordinator):
    """Review findings 2 and 4: an ask without delivery proof, or a probe
    past the shared time admission, is never repaired (equals OFF)."""

    async def _one_reply(self, clock, setup, reply=UNRELATED):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            message = setup(agent, hooks) if setup is not None else None
            context = types.SimpleNamespace(items=[])
            try:
                await hooks["on_native_turn"](
                    reply, message or types.SimpleNamespace(text_content=reply), context)
            except sys.modules["livekit.agents"].StopResponse:
                pass
            await asyncio.sleep(.8)
            result = self.snapshot(agent, client, hooks)
            ledger = agent._spontaneous_probe_ledger
            result.update(
                s07=_categories(hooks), ledger=(ledger.total, ledger.essential_total),
                instructions="\n".join(str(i.get("content")) for i in context.items),
            )
            return result
        finally:
            await self.close(hooks)

    def _pair(self, setup, reply=UNRELATED, baseline=None):
        # With S01 forced on, OFF also turns S01 off (it needs the master), so
        # the S07-isolating baseline is the bundle with only S07 off.
        if baseline is None:
            s01_on = (os.getenv("PHONE_INTERRUPTED_CREDIT_GUARD") or "").strip().lower() == "on"
            baseline = CHILD_OFF if s01_on else OFF
        scenario = lambda clock: self._one_reply(clock, setup, reply)  # noqa: E731
        return self.run_virtual(scenario, baseline), self.run_virtual(scenario, ON)

    def _assert_baseline(self, off, on, s07=()):
        for key in ("keys", "boundaries", "answer_reasks", "interrupt_reasks",
                    "objective", "instructions"):
            self.assertEqual(on[key], off[key], key)
        self.assertEqual(on["s07"], list(s07))
        self.assertEqual(on["ledger"], (0, 0))

    def test_control_delivered_ask_is_repaired(self):
        off, on = self._pair(None)
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["keys"], [])
        self.assertEqual(off["keys"], ["k1"])

    # -- finding 2: delivery proof of the ORIGINAL ask -----------------
    @staticmethod
    def _interrupted(agent, hooks):
        hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
        agent._prior_turn_interrupted_snapshot()["value"] = True

    @staticmethod
    def _incomplete(agent, hooks):
        hooks["assistant_delivery_complete"].clear()

    @staticmethod
    def _overlap(agent, hooks):
        hooks["latest_assistant_anchor"][0] = _T0_MS
        agent._screening_anchor[0] = _T0_MS - 60_000
        return types.SimpleNamespace(
            text_content=UNRELATED,
            metrics={"started_speaking_at": (_T0_MS - 1_000) / 1000.0}, created_at=None)

    @staticmethod
    def _delivery_cap(agent, hooks):
        hooks["latest_assistant"][0] = "Thanks for sharing that with me."
        agent._ask_drift_reask_counts.update({"k1": 2})

    @staticmethod
    def _interrupted_cap(agent, hooks):
        hooks["assistant_delivery_complete"].clear()
        hooks["reply_handle"][0] = _FakeSpeech(interrupted=True)
        agent._prior_turn_interrupted_snapshot()["value"] = True
        agent._interrupted_reask_counts.update({"k1": 1})

    def test_interrupted_original_ask_is_not_repaired(self):
        # With S01 on, the baseline is the bundle with only S07 off (S01's own
        # suite pins S01 against OFF).
        for guard, baseline in (("off", OFF), ("on", CHILD_OFF)):
            with self.subTest(s01=guard), patch.dict(
                    os.environ, {"PHONE_INTERRUPTED_CREDIT_GUARD": guard}):
                self._assert_baseline(*self._pair(self._interrupted, baseline=baseline))

    def test_incomplete_original_ask_is_not_repaired(self):
        self._assert_baseline(*self._pair(self._incomplete))

    def test_overlapping_reply_is_not_repaired(self):
        self._assert_baseline(*self._pair(self._overlap))

    def test_delivery_gate_cap_exhaustion_is_not_repaired(self):
        off, on = self._pair(self._delivery_cap)
        self._assert_baseline(off, on)
        self.assertEqual(on["keys"], ["k1"], "the bounded delivery gate advances once")

    def test_interrupted_cap_forced_advance_is_not_repaired(self):
        off, on = self._pair(self._interrupted_cap)
        self._assert_baseline(off, on)
        self.assertEqual(on["interrupt_reasks"], {"k1": 1})

    # -- finding 4: shared time admission ------------------------------
    def test_no_new_repair_at_or_after_420_s_connected(self):
        def late(agent, hooks):
            agent._probe_clock["started_mono"] = agent_mod._monotonic() - 430.0
        self._assert_baseline(*self._pair(late), s07=("essential_connected_elapsed",))

    def test_no_new_repair_once_the_episode_used_45_s(self):
        def long_episode(agent, hooks):
            agent._probe_clock["episode_mono"]["k1"] = agent_mod._monotonic() - 50.0
        self._assert_baseline(*self._pair(long_episode), s07=("essential_episode_elapsed",))

    def test_threaded_answered_anchor_drives_connected_time(self):
        anchor = [None]
        type(self).COORDINATOR_EXTRA = {"connected_anchor_ms": anchor}
        try:
            # Unknown connected time never admits a new probe.
            self._assert_baseline(*self._pair(None), s07=("essential_time_unknown",))

            def answered(seconds_ago):
                def setup(agent, hooks):
                    anchor[0] = int(round((agent_mod.time.time() - seconds_ago) * 1000))
                return setup
            # The consent leg counts: 430 s since the answer refuses even
            # though the coordinator itself just started.
            self._assert_baseline(*self._pair(answered(430.0)),
                                  s07=("essential_connected_elapsed",))
            off, on = self._pair(answered(200.0))
            self.assertEqual(on["s07"], ["essential_hold"])
            self.assertEqual(on["ledger"], (1, 1))
        finally:
            type(self).COORDINATOR_EXTRA = {}

    def test_session_call_site_threads_the_answered_anchor(self):
        source = Path(agent_mod.__file__).read_text(encoding="utf-8")
        self.assertIn("connected_anchor_ms=answered_anchor,  # M036 S07", source)


class TestEssentialRepairCorrection(_S07Coordinator):
    """Review finding 3: a pay correction after a repair keeps both values on
    the right key, one boundary, and no further counter movement."""

    def test_correction_after_repair_keeps_both_values(self):
        answer = "Current is ten lakhs."
        correction = "Sorry, I meant twelve lakhs, not ten."
        off, on = self.case(["Thirty days.", UNRELATED, answer], fragment=(2, correction))
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertEqual(on["trace"][1]["answer_reasks"], {"k2": 1})
        self.assertEqual(on["keys"], ["k1", "k2"])
        k2 = [row for row in on["boundaries"] if row[0] == "k2"]
        self.assertEqual(len(k2), 1, "one boundary (one CAS) for the key")
        words = " ".join(text for _, text in k2[0][3])
        self.assertIn(answer, words)
        self.assertIn(correction, words)
        self.assertNotIn(UNRELATED, words)
        self.assertEqual(on["answer_reasks"], {"k2": 1}, "counters unchanged after the repair")
        self.assertEqual(on["ledger"], (1, 1))
        self.assertEqual(on["outcomes"], ["asked_answered", "asked_answered"])



class TestCorrectionHoldFinalReview(_S07Coordinator):
    """Lane D final review, findings 1 and 2 (S07 on, S01 on and off).

    1. A real notice answer that carries a correction word ("I meant ...")
       is never held as a correction: the turn runs exactly as before lane D.
    2. A bare marker ("Sorry, correction:") never holds on its own; and a
       held correction whose corrected content continues in a pre-audio
       fragment stays ONE turn: the thank-you line is kept, the fragment is
       never committed as the notice answer, and the bot never says it
       "didn't quite catch" a correction it heard.
    """

    QUESTIONS = (("k1", OFFICE_Q), ("k2", NOTICE_Q), ("k3", CURRENT_Q))
    S01_ON = dict(ON, PHONE_INTERRUPTED_CREDIT_GUARD="on")
    FIRST = PREVIOUS_ROLE_ANSWER
    ANSWER = "My notice period is thirty days."
    CORRECTION_LINE = (phone.PHONE_ESSENTIAL_CORRECTION_LEAD + " "
                       + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)

    def _prelane(self, scenario, profile):
        """The same schedule with lane D's correction branch disabled."""
        with patch.object(phone, "phone_essential_self_correction", lambda *a, **k: None):
            return self.run_virtual(scenario, profile)

    def test_a_real_notice_answer_with_a_correction_word_runs_as_before(self):
        for answer in ("Sorry, I meant I am not working right now.", "I meant ASAP.",
                       "Correction, I'm currently free.", "I misspoke, it's negotiable."):
            scenario = lambda clock, answer=answer: self.run_turns(  # noqa: E731
                clock, [self.FIRST, answer])
            for label, profile in (("S01+S07", self.S01_ON), ("S07", ON)):
                with self.subTest(answer=answer, profile=label):
                    on = self.run_virtual(scenario, profile)
                    self.assertNotIn("essential_hold", on["s07"])
                    self.assertFalse(any(
                        phone.PHONE_ESSENTIAL_CORRECTION_LEAD in (t["fallback"] or "")
                        for t in on["trace"]))
                    self.assertEqual(on["keys"], ["k1", "k2"], "the answer is the notice answer")
                    self.assertEqual(self._comparable(on),
                                     self._comparable(self._prelane(scenario, profile)))

    def test_a_bare_marker_split_final_is_judged_as_one_final(self):
        """Fix integration 2 (F1). Lane D pinned this split ("Sorry,
        correction:" | pre-audio "five years, not six.") to the pre-lane path:
        the merged words were committed as the notice answer and the real
        notice answer reached no boundary, so the notice question was skipped
        only because STT split one sentence. Under the owner's rule that pin
        was wrong. The merged text is now judged exactly as one final with the
        same words: the correction is thanked, the notice period asked, and the
        boundaries equal the unsplit ones. A bare marker ALONE still never
        holds (`test_answers_refusals_and_bare_markers_never_take_this_branch`).
        """
        split = lambda clock: self.run_turns(  # noqa: E731
            clock, [self.FIRST, "Sorry, correction:", self.ANSWER],
            fragment=(1, "five years, not six."))
        whole = lambda clock: self.run_turns(  # noqa: E731
            clock, [self.FIRST, "Sorry, correction: five years, not six.", self.ANSWER])
        for label, profile in (("S01+S07", self.S01_ON), ("S07", ON)):
            with self.subTest(profile=label):
                on = self.run_virtual(split, profile)
                one = self.run_virtual(whole, profile)
                self.assertIn("essential_hold", on["s07"])
                self.assertIn("essential_hold", one["s07"])
                self.assertFalse(any("didn't quite catch" in (t["fallback"] or "")
                                     for t in on["trace"]))
                self.assertIn(self.CORRECTION_LINE, [t["fallback"] for t in on["trace"]])
                self.assertEqual(on["keys"], ["k1", "k2"])
                self.assertEqual(on["keys"], one["keys"])
                self.assertEqual(on["outcomes"], one["outcomes"])
                self.assertEqual(on["boundaries"], one["boundaries"])
                self.assertEqual(on["boundaries"][1][3][-1], ("candidate", self.ANSWER))

    def test_a_held_correction_keeps_its_line_through_a_pre_audio_fragment(self):
        # (A bare-short fragment such as "not six." takes the inherited
        # interrupted re-ask of the notice question before S07 sees it.)
        held = "Sorry, correction: I have five years of experience,"
        fragment = "not six years, I counted wrong."
        turns = [self.FIRST, held, self.ANSWER]
        scenario = lambda clock: self.run_turns(  # noqa: E731
            clock, turns, fragment=(1, fragment))
        on = self.run_virtual(scenario, self.S01_ON)
        self.assertEqual(on["s07"], ["essential_hold", "essential_fragment_kept"])
        self.assertEqual(on["trace"][1]["fallback"], self.CORRECTION_LINE)
        self.assertFalse(any("didn't quite catch" in (t["fallback"] or "") for t in on["trace"]))
        self.assertEqual(on["keys"], ["k1", "k2"])
        k1, k2 = on["boundaries"]
        self.assertEqual([text for speaker, text in k1[3] if speaker == "candidate"], [self.FIRST])
        self.assertEqual([text for speaker, text in k2[3] if speaker == "candidate"],
                         [held, fragment, self.ANSWER])
        self.assertEqual(k2[3][-1], ("candidate", self.ANSWER))
        self.assertEqual(on["outcomes"], ["asked_answered", "asked_answered"])
        self.assertEqual(on["ledger"], (1, 1), "the fragment is no second repair")
        # S07 alone: the same single held turn, the fragment carried nowhere.
        alone = self.run_virtual(scenario, ON)
        self.assertEqual(alone["s07"], ["essential_hold", "essential_fragment_kept"])
        self.assertEqual(alone["trace"][1]["fallback"], self.CORRECTION_LINE)
        self.assertEqual(alone["keys"], ["k1", "k2"])
        self.assertEqual([text for speaker, text in alone["boundaries"][1][3]
                          if speaker == "candidate"], [self.ANSWER])

    def test_a_held_correction_then_a_notice_fragment_is_never_held_again(self):
        """The fragment brings the notice answer: the hold is not kept (the
        inherited continuation path owns it, as for every S07 hold)."""
        held = "Sorry, correction: five years, not six."
        turns = [self.FIRST, held, "Okay."]
        scenario = lambda clock: self.run_turns(  # noqa: E731
            clock, turns, fragment=(1, "And my notice is thirty days."))
        on = self.run_virtual(scenario, self.S01_ON)
        self.assertEqual(on["s07"], ["essential_hold"])
        self.assertFalse(any("didn't quite catch" in (t["fallback"] or "") for t in on["trace"]))
        k2 = [row for row in on["boundaries"] if row[0] == "k2"]
        self.assertEqual(len(k2), 1)
        self.assertIn("thirty days", " ".join(text for _, text in k2[0][3]))


class TestSplitFinalCommitLandsFirst(_S07Coordinator):
    """Fix integration 2 (S01): a split final never skips a mandatory question.

    Lane D's repro: "Sorry, correction:" is taken as the notice answer and its
    advance reply is authored; "five years, not six." arrives before that
    reply's first audio and is coalesced; the reply then plays and the
    candidate answers the notice question again in the same event-loop tick,
    while the notice commit is still in flight. The turn read the plan at the
    OLD cursor (notice), the commit then landed, and the new exchange paired
    the notice key with the CTC index: k2 was committed twice and the CTC
    question was never asked (keys k1, k2, k2). With S01 on, the in-flight
    commit of the exchange whose reply already played lands BEFORE the turn
    reads the plan, exactly as it does with ordinary timing.
    """

    QUESTIONS = (("k1", OFFICE_Q), ("k2", NOTICE_Q), ("k3", CURRENT_Q))
    FIRST = PREVIOUS_ROLE_ANSWER
    NOTICE_ANSWER = "My notice period is thirty days."
    CTC_ANSWER = "My current fixed CTC is ten lakhs per annum."
    S01_ON = dict(ON, PHONE_INTERRUPTED_CREDIT_GUARD="on")
    ALL_ON = {**{name: "on" for name in phone_m036_bundle.CHILD_NAMES}, "PHONE_M036_BUNDLE": "on",
              "PHONE_FOLLOWUP_WORDING": "fixed", "PHONE_CANDIDATE_QNA_HOLD": "off"}  # M061 S28: the hold has its own tests; this suite pins today's behaviour
    MASTER_OFF_ALL = {**ALL_ON, "PHONE_M036_BUNDLE": "off"}
    #: The coalesced split (lane D's repro): the reply after it re-asks notice.
    SPLIT = ("Sorry, correction:", "five years, not six.")
    #: A split whose second final is taken as the notice answer: the reply
    #: after it asks CTC and the candidate gives notice again. (The broad
    #: answer gate then credits that notice sentence to CTC with ordinary
    #: timing too; S07 abstains on number words by design. Not a split-timing
    #: defect, so only the structural invariant is pinned for it here.)
    SPLIT_ANSWERED = ("Sorry, give me a moment, I", "was thinking about my role.")
    SPLITS = (SPLIT, SPLIT_ANSWERED)

    def _scenario(self, first, fragment, *, answer_ctc=True):
        turns = [self.FIRST, first, self.NOTICE_ANSWER] + ([self.CTC_ANSWER] if answer_ctc else [])
        return lambda clock: self.run_turns(clock, turns, fragment=(1, fragment))  # noqa: E731

    def test_every_boundary_pairs_its_own_key_and_index(self):
        for first, fragment in self.SPLITS:
            scenario = self._scenario(first, fragment, answer_ctc=False)
            for label, profile in (("S01+S06+S07", self.S01_ON), ("all children", self.ALL_ON)):
                with self.subTest(split=first, profile=label):
                    on = self.run_virtual(scenario, profile)
                    plan = [key for key, _ in self.QUESTIONS]
                    pairs = [(row[0], row[1]) for row in on["boundaries"]]
                    self.assertEqual(pairs, [(plan[i], i) for i in range(len(pairs))])
                    self.assertEqual(len(set(on["keys"])), len(on["keys"]), on["keys"])
                    self.assertIn(CURRENT_Q, [t["objective"] for t in on["trace"]])

    def test_no_key_is_committed_twice_and_ctc_is_asked_and_committed(self):
        for first, fragment in (self.SPLIT,):
            scenario = self._scenario(first, fragment)
            for label, profile in (("S01+S06+S07", self.S01_ON), ("all children", self.ALL_ON)):
                with self.subTest(split=first, profile=label):
                    on = self.run_virtual(scenario, profile)
                    self.assertEqual(on["keys"], ["k1", "k2", "k3"], on["outcomes"])
                    self.assertEqual(
                        [(row[0], row[1]) for row in on["boundaries"]],
                        [("k1", 0), ("k2", 1), ("k3", 2)],
                        "every boundary pairs a key with its own plan index",
                    )
                    asked = [t["objective"] for t in on["trace"][:3]]
                    self.assertIn(CURRENT_Q, asked, "the CTC question is asked before its answer")
                    ctc = on["boundaries"][2][3]
                    self.assertEqual(ctc[-1], ("candidate", self.CTC_ANSWER))

    def test_the_owed_ctc_question_is_never_skipped_for_the_closing(self):
        """The original three-turn repro: the call must not close with CTC owed."""
        for first, fragment in (self.SPLIT,):
            scenario = self._scenario(first, fragment, answer_ctc=False)
            for label, profile in (("S01+S06+S07", self.S01_ON), ("all children", self.ALL_ON)):
                with self.subTest(split=first, profile=label):
                    on = self.run_virtual(scenario, profile)
                    self.assertEqual(on["keys"], ["k1", "k2"])
                    self.assertEqual(on["trace"][-1]["objective"], CURRENT_Q)
                    self.assertNotEqual(on["phase"], "closing")

    def test_master_off_with_every_child_on_keeps_the_baseline(self):
        for first, fragment in self.SPLITS:
            scenario = self._scenario(first, fragment)
            with self.subTest(split=first):
                self.assertEqual(
                    self._comparable(self.run_virtual(scenario, self.MASTER_OFF_ALL)),
                    self._comparable(self.run_virtual(scenario, OFF)),
                )


class TestFixIntegration2SplitAndCredit(_S07Coordinator):
    """Fix integration 2 review findings F1-F5 and F7 (coordinator level).

    F1: a split correction is judged as one final. F2: a slow commit never
    makes a turn read the stale question, and never adds more than the short
    split wait. F3: an aside after "give me a moment" and an answer to the
    OTHER essential question are never credited to the asked key. F4: the
    fallback re-armed after a coalesce asks the question owed next. F5: an
    unrelated in-flight task never holds a turn. F7: the realistic delivery
    (the reply that was really in flight plays) and per-key answer text.
    """

    QUESTIONS = (("k1", OFFICE_Q), ("k2", NOTICE_Q), ("k3", CURRENT_Q))
    FIRST = PREVIOUS_ROLE_ANSWER
    NOTICE_ANSWER = "My notice period is thirty days."
    CTC_ANSWER = "My current fixed CTC is ten lakhs per annum."
    S01_ON = dict(ON, PHONE_INTERRUPTED_CREDIT_GUARD="on")
    ALL_ON = {**{name: "on" for name in phone_m036_bundle.CHILD_NAMES}, "PHONE_M036_BUNDLE": "on",
              "PHONE_FOLLOWUP_WORDING": "fixed", "PHONE_CANDIDATE_QNA_HOLD": "off"}  # M061 S28: the hold has its own tests; this suite pins today's behaviour
    MASTER_OFF_ALL = {**ALL_ON, "PHONE_M036_BUNDLE": "off"}
    CORRECTION_LINE = (phone.PHONE_ESSENTIAL_CORRECTION_LEAD + " "
                       + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)
    ASIDE_LINE = phone.PHONE_ESSENTIAL_ASIDE_LEAD + " " + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK
    OTHER_TOPIC_CTC_LINE = phone.PHONE_ESSENTIAL_OTHER_TOPIC_LEAD + " " + CURRENT_Q

    async def drive(self, clock, turns, *, fragment=None, slow=0.0, judge=False,
                    real=False, unrelated_task=False):
        """`run_turns` plus a slow commit RPC, the coverage judge, per-turn
        hook durations and (``real``) delivery of the reply that was really in
        flight when the fragment was coalesced."""
        agent, session, state, client, hooks = await self.coordinator(
            coverage_judge_enabled=judge)
        original = client.commit_boundary

        async def slow_commit(*args, **kwargs):
            await asyncio.sleep(slow)
            return await original(*args, **kwargs)

        if slow:
            client.commit_boundary = slow_commit
        dummy = None
        try:
            hooks["assistant_delivery_complete"].set()
            trace, durations = [], []
            for index, text in enumerate(turns):
                if unrelated_task and index == 1 and dummy is None:
                    dummy = asyncio.ensure_future(asyncio.sleep(60))
                    agent._commit_tasks.add(dummy)
                started = asyncio.get_running_loop().time()
                context = await self.turn(hooks, text)
                durations.append(asyncio.get_running_loop().time() - started)
                authored = agent._endpointing_reply_snapshot.get("fallback")
                if fragment is not None and index == fragment[0]:
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].clear()
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_handle"][0] = _FakeSpeech()
                    context = await self.turn(hooks, fragment[1])
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "fallback": snapshot.get("fallback"),
                    "objective": agent._generation_objective,
                    "instructions": "\n".join(str(i.get("content")) for i in context.items),
                })
                held = snapshot.get("fallback") or ""
                spoken = (
                    authored if real and fragment is not None and index == fragment[0]
                    and phone.PHONE_ESSENTIAL_CORRECTION_LEAD not in held
                    and phone.PHONE_ESSENTIAL_ASIDE_LEAD not in held
                    and phone.PHONE_ESSENTIAL_OTHER_TOPIC_LEAD not in held
                    else held
                )
                self.deliver(hooks, spoken or "")
            await asyncio.sleep(4 * slow + 1.5)
            result = self.snapshot(agent, client, hooks)
            result.update(
                trace=trace, durations=durations,
                outcomes=[row["disposition"] for row in client.boundaries],
                s07=_categories(hooks),
                s01=[
                    call.kwargs.get("error_category")
                    for call in hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
                    if call.kwargs.get("error_type") == "phone_interrupted_recovery"
                ],
            )
            return result
        finally:
            if dummy is not None:
                dummy.cancel()
                agent._commit_tasks.discard(dummy)
            await self.close(hooks)

    @staticmethod
    def _texts(result):
        return {
            row[0]: [text for speaker, text in row[3] if speaker == "candidate"]
            for row in result["boundaries"]
        }

    def _assert_plan_complete(self, result, *, notice=NOTICE_ANSWER, ctc=CTC_ANSWER):
        self.assertEqual(result["keys"], ["k1", "k2", "k3"], result["outcomes"])
        self.assertEqual([(row[0], row[1]) for row in result["boundaries"]],
                         [("k1", 0), ("k2", 1), ("k3", 2)])
        texts = self._texts(result)
        self.assertEqual(texts["k1"][-1], self.FIRST)
        self.assertEqual(texts["k2"][-1], notice, "the notice answer is the notice key's")
        self.assertEqual(texts["k3"][-1], ctc, "the CTC answer is the CTC key's")
        self.assertNotIn(ctc, " ".join(texts["k2"]))
        self.assertNotIn(notice, " ".join(texts["k3"]))
        objectives = [t["objective"] for t in result["trace"]]
        self.assertEqual(objectives.count(CURRENT_Q), 1, "CTC asked exactly once")

    # ── F1 ────────────────────────────────────────────────────────────────
    def test_f1_a_split_correction_equals_one_final(self):
        split = lambda clock, real: self.drive(  # noqa: E731
            clock, [self.FIRST, "Sorry, correction:", self.NOTICE_ANSWER, self.CTC_ANSWER],
            fragment=(1, "five years, not six."), real=real)
        whole = lambda clock: self.drive(  # noqa: E731
            clock, [self.FIRST, "Sorry, correction: five years, not six.",
                    self.NOTICE_ANSWER, self.CTC_ANSWER])
        for label, profile in (("S01+S06+S07", self.S01_ON), ("S06+S07", ON),
                               ("all children", self.ALL_ON)):
            one = self.run_virtual(whole, profile)
            for real in (False, True):
                with self.subTest(profile=label, real=real):
                    on = self.run_virtual(lambda clock: split(clock, real), profile)
                    self._assert_plan_complete(on)
                    self.assertIn(self.CORRECTION_LINE, [t["fallback"] for t in on["trace"]])
                    self.assertIn("essential_hold", on["s07"])
                    self.assertEqual(on["boundaries"], one["boundaries"])
                    self.assertEqual(on["outcomes"], one["outcomes"])
                    self.assertEqual(on["outcomes"], ["asked_answered"] * 3)

    def test_f1_flag_off_keeps_the_baseline(self):
        scenario = lambda clock: self.drive(  # noqa: E731
            clock, [self.FIRST, "Sorry, correction:", self.NOTICE_ANSWER, self.CTC_ANSWER],
            fragment=(1, "five years, not six."))
        off = self.run_virtual(scenario, OFF)
        self.assertEqual(off["s07"], [])
        for profile in (self.MASTER_OFF_ALL, MASTER_OFF):
            self.assertEqual(self._comparable(self.run_virtual(scenario, profile)),
                             self._comparable(off))

    # ── F2 / F7 ───────────────────────────────────────────────────────────
    def test_f2_a_slow_commit_never_reads_the_stale_question(self):
        turns = [self.FIRST, "My notice period is", self.CTC_ANSWER]
        for slow in (0.5, 2.9, 3.5):
            for judge in (True, False):
                for real in (True, False):
                    for label, profile in (("S01+S06+S07", self.S01_ON),
                                           ("all children", self.ALL_ON)):
                        with self.subTest(slow=slow, judge=judge, real=real, profile=label):
                            on = self.run_virtual(lambda clock: self.drive(
                                clock, turns, fragment=(1, "thirty days."), slow=slow,
                                judge=judge, real=real), profile)
                            self._assert_plan_complete(
                                on, notice="My notice period is thirty days.")
                            objectives = [t["objective"] for t in on["trace"]]
                            self.assertEqual(objectives.count(NOTICE_Q), 1, "notice asked once")
                            if judge:
                                # Production default (judge on): the split wait
                                # is the only wait, bounded.
                                bound = agent_mod.PHONE_SPLIT_COMMIT_WAIT_SEC + 0.1
                                self.assertTrue(all(d <= bound for d in on["durations"]),
                                                on["durations"])
                            if judge and slow > agent_mod.PHONE_SPLIT_COMMIT_WAIT_SEC:
                                self.assertIn("split_commit_pinned", on["s01"])

    def test_f2_flag_off_keeps_the_baseline(self):
        turns = [self.FIRST, "My notice period is", self.CTC_ANSWER]
        for judge in (True, False):
            scenario = lambda clock, judge=judge: self.drive(  # noqa: E731
                clock, turns, fragment=(1, "thirty days."), slow=3.5, judge=judge)
            with self.subTest(judge=judge):
                self.assertEqual(
                    self._comparable(self.run_virtual(scenario, self.MASTER_OFF_ALL)),
                    self._comparable(self.run_virtual(scenario, OFF)))

    # ── F3 ────────────────────────────────────────────────────────────────
    def test_f3_an_aside_after_give_me_a_moment_is_not_the_notice_answer(self):
        schedules = {
            "split": dict(turns=[self.FIRST, "Sorry, give me a moment, I",
                                 self.NOTICE_ANSWER, self.CTC_ANSWER],
                          fragment=(1, "was thinking about my role.")),
            "two finals": dict(turns=[self.FIRST, "Sorry, give me a moment, I",
                                      "was thinking about my role.",
                                      self.NOTICE_ANSWER, self.CTC_ANSWER]),
        }
        for name, schedule in schedules.items():
            for label, profile in (("S06+S07", ON), ("S01+S06+S07", self.S01_ON),
                                   ("all children", self.ALL_ON)):
                with self.subTest(schedule=name, profile=label):
                    on = self.run_virtual(
                        lambda clock, s=schedule: self.drive(clock, **s), profile)
                    self._assert_plan_complete(on)
                    fallbacks = [t["fallback"] for t in on["trace"]]
                    if name == "split":
                        # The aside continues the held line before its audio.
                        self.assertIn(self.ASIDE_LINE, fallbacks)
                        self.assertIn("essential_aside", on["s07"])
                    else:
                        # A separate final after "Take your time." played: the
                        # inherited delivery gate already re-asks the notice
                        # question (the latest line never asked it).
                        self.assertEqual(fallbacks[1], "Take your time.")
                        self.assertEqual(on["trace"][2]["objective"], NOTICE_Q)

    def test_f3_the_notice_answer_given_to_the_pay_question_is_not_the_pay_answer(self):
        turns = [self.FIRST, self.NOTICE_ANSWER, self.NOTICE_ANSWER, self.CTC_ANSWER]
        for label, profile in (("S06+S07", ON), ("all children", self.ALL_ON)):
            with self.subTest(profile=label):
                on = self.run_virtual(lambda clock: self.drive(clock, turns), profile)
                self.assertEqual(on["keys"], ["k1", "k2", "k3"])
                texts = self._texts(on)
                self.assertEqual(texts["k2"][-1], self.NOTICE_ANSWER)
                self.assertEqual(texts["k3"][-1], self.CTC_ANSWER)
                self.assertIn(self.OTHER_TOPIC_CTC_LINE, [t["fallback"] for t in on["trace"]])
                self.assertIn("essential_other_topic", on["s07"])

    def test_f3_a_pay_answer_given_to_the_notice_question_is_not_the_notice_answer(self):
        turns = [self.FIRST, self.CTC_ANSWER, self.NOTICE_ANSWER, self.CTC_ANSWER]
        line = (phone.PHONE_ESSENTIAL_OTHER_TOPIC_LEAD + " "
                + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)
        for label, profile in (("S06+S07", ON), ("all children", self.ALL_ON)):
            with self.subTest(profile=label):
                on = self.run_virtual(lambda clock: self.drive(clock, turns), profile)
                self.assertEqual(on["keys"], ["k1", "k2", "k3"])
                texts = self._texts(on)
                self.assertEqual(texts["k2"][-1], self.NOTICE_ANSWER)
                self.assertEqual(texts["k3"][-1], self.CTC_ANSWER)
                self.assertIn(line, [t["fallback"] for t in on["trace"]])

    def test_f3_flag_off_keeps_the_baseline(self):
        for turns, fragment in (
            ([self.FIRST, "Sorry, give me a moment, I", self.NOTICE_ANSWER, self.CTC_ANSWER],
             (1, "was thinking about my role.")),
            ([self.FIRST, self.NOTICE_ANSWER, self.NOTICE_ANSWER, self.CTC_ANSWER], None),
            ([self.FIRST, self.CTC_ANSWER, self.NOTICE_ANSWER, self.CTC_ANSWER], None),
        ):
            scenario = lambda clock, t=turns, f=fragment: self.drive(  # noqa: E731
                clock, t, fragment=f)
            with self.subTest(turns=turns[1]):
                off = self.run_virtual(scenario, OFF)
                for profile in (self.MASTER_OFF_ALL, MASTER_OFF, PREREQ_OFF):
                    self.assertEqual(self._comparable(self.run_virtual(scenario, profile)),
                                     self._comparable(off))

    # ── F4 ────────────────────────────────────────────────────────────────
    def test_f4_the_fallback_after_a_coalesce_asks_the_next_question(self):
        # The re-armed fallback is what plays when the watchdog / S02 fires.
        turns = [self.FIRST, "My notice period is", self.CTC_ANSWER]
        for label, profile in (("S01+S06+S07", self.S01_ON), ("all children", self.ALL_ON)):
            with self.subTest(profile=label):
                on = self.run_virtual(lambda clock: self.drive(
                    clock, turns, fragment=(1, "thirty days.")), profile)
                after_fragment = on["trace"][1]
                self.assertEqual(after_fragment["objective"], CURRENT_Q)
                self.assertIn(CURRENT_Q, after_fragment["fallback"])
                self._assert_plan_complete(on, notice="My notice period is thirty days.")

    # ── F5 ────────────────────────────────────────────────────────────────
    def test_f5_an_unrelated_in_flight_task_never_holds_the_turn(self):
        turns = [self.FIRST, "My notice period is", self.CTC_ANSWER]
        for label, profile in (("S01+S06+S07", self.S01_ON), ("all children", self.ALL_ON)):
            with self.subTest(profile=label):
                on = self.run_virtual(lambda clock: self.drive(
                    clock, turns, fragment=(1, "thirty days."), slow=0.3, judge=True,
                    real=True, unrelated_task=True), profile)
                self._assert_plan_complete(on, notice="My notice period is thirty days.")
                self.assertTrue(all(d <= 0.4 for d in on["durations"]), on["durations"])


class TestFixIntegration2Predicates(unittest.TestCase):
    """F3's two narrow predicates: what they hold, and what they never hold."""

    def test_other_topic_holds_only_the_other_essential_answer(self):
        for objective, reply in (
            (CURRENT_Q, "My notice period is thirty days."),
            (CURRENT_Q, "Notice period is 60 days."),
            (CURRENT_Q, "My notice is two months."),
            (NOTICE_Q, "My current CTC is ten lakhs per annum."),
            (NOTICE_Q, "I'm expecting 12 LPA."),
        ):
            with self.subTest(reply=reply):
                self.assertIsNotNone(phone.phone_essential_other_topic_kind(objective, reply))
        for objective, reply in (
            (CURRENT_Q, "Ten lakhs per annum."),
            (CURRENT_Q, "Thirty days notice, and my CTC is ten lakhs."),
            (CURRENT_Q, "I can join immediately."),
            (CURRENT_Q, "What is the notice period you need?"),
            (CURRENT_Q, "I'd prefer not to share my notice period."),
            (NOTICE_Q, "Thirty days."),
            (NOTICE_Q, "Thirty days, my CTC is ten lakhs."),
            (NOTICE_Q, "I can join in one month, current package is ten lakhs."),
            (NOTICE_Q, "Is the salary negotiable?"),
            (OFFICE_Q, "My notice period is thirty days."),
        ):
            with self.subTest(control=reply):
                self.assertIsNone(phone.phone_essential_other_topic_kind(objective, reply))

    def test_aside_holds_only_a_thinking_aloud_aside_after_a_hold(self):
        hold = "Sorry, give me a moment, I"
        self.assertEqual(phone.phone_turn_substance(hold), phone.PHONE_SUBSTANCE_THINKING)
        for reply in ("was thinking about my role.", "was thinking about it.",
                      "I was thinking about the team."):
            with self.subTest(reply=reply):
                self.assertEqual(phone.phone_essential_aside_kind(NOTICE_Q, hold, reply), "notice")
        for reply in ("think it's thirty days.", "can join immediately.",
                      "was thinking, it's negotiable.", "I'm serving notice right now.",
                      "I am not working currently.", "I don't know.", "what was the question?",
                      "think 30.", "can you repeat that?", "I'm a fresher."):
            with self.subTest(control=reply):
                self.assertIsNone(phone.phone_essential_aside_kind(NOTICE_Q, hold, reply))
        # The previous final must itself have been held as thinking.
        self.assertIsNone(phone.phone_essential_aside_kind(
            NOTICE_Q, "I worked in operations.", "was thinking about my role."))
        self.assertIsNone(phone.phone_essential_aside_kind(
            OFFICE_Q, hold, "was thinking about my role."))

    def test_new_copy_is_not_legal_wording_and_has_no_numbers(self):
        for text in (phone.PHONE_ESSENTIAL_OTHER_TOPIC_LEAD, phone.PHONE_ESSENTIAL_ASIDE_LEAD):
            self.assertNotRegex(text.lower(), r"record|consent|opt[- ]?out|appeal|jurisdiction")
            self.assertNotRegex(text, r"\d")
        self.assertEqual(
            phone.phone_essential_repair_line("notice", NOTICE_Q, style="aside"),
            phone.PHONE_ESSENTIAL_ASIDE_LEAD + " " + phone.PHONE_ESSENTIAL_CORRECTION_NOTICE_ASK)
        self.assertEqual(
            phone.phone_essential_repair_line("compensation", CURRENT_Q, style="other_topic"),
            phone.PHONE_ESSENTIAL_OTHER_TOPIC_LEAD + " " + CURRENT_Q)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
