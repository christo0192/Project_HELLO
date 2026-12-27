"""S13 model-worded follow-ups: the rollback value and the pure pieces.

Synthetic, no providers. `PHONE_FOLLOWUP_WORDING` = ``model`` (default) |
``fixed`` (rollback: today's fixed S13 lines, byte for byte). It is a child
configuration value of S13 (no new child flag), read only when S13 is
effective, declared like ``PHONE_SPEECH_YIELD_SEC``.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import unittest
from unittest.mock import patch

import phone
import phone_m036_bundle as bundle

VOICE = Path(__file__).resolve().parents[1]
ROOT = VOICE.parents[1]
NAME = "PHONE_FOLLOWUP_WORDING"

#: Pinned with scripts/m036-release-profile.test.mjs (VOICE_ROLLBACK_WORDING).
FINGERPRINT_ROLLBACK_WORDING = "0da0-8145-b80b-55eb"


class TestRollbackValue(unittest.TestCase):
    def test_reader_is_exact_and_defaults_to_model(self):
        cases = {
            None: ("model", False), "model": ("model", False), " model ": ("model", False),
            "fixed": ("fixed", False), " fixed ": ("fixed", False),
            "": ("model", True), "FIXED": ("model", True), "Fixed": ("model", True),
            "garbage": ("model", True), "off": ("model", True),
        }
        for raw, (value, invalid) in cases.items():
            with self.subTest(raw=raw), patch.dict(os.environ, {}, clear=True):
                if raw is not None:
                    os.environ[NAME] = raw
                self.assertEqual(phone.phone_followup_wording(), value)
                self.assertEqual(phone.phone_followup_wording_invalid(), invalid)
        self.assertEqual((phone.PHONE_FOLLOWUP_WORDING_MODEL, phone.PHONE_FOLLOWUP_WORDING_FIXED),
                         ("model", "fixed"))

    def test_literal_read_is_scanner_visible(self):
        source = (VOICE / "phone.py").read_text(encoding="utf-8")
        self.assertEqual(source.count(f'os.getenv("{NAME}")'), 1)

    def test_declared_like_the_other_bundle_config_values(self):
        self.assertIn((NAME, "model"), bundle.CONFIG_DEFAULTS)
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][NAME],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(NAME, schema["components"]["api"]["variables"])
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(rf"^{NAME}=model$", example, re.M)), 1)
        manifest = (VOICE / "fly.phone.toml").read_text(encoding="utf-8")
        self.assertEqual(len(re.findall(rf'^  {NAME} = "model"$', manifest, re.M)), 1)
        self.assertNotIn(NAME, (VOICE / "fly.toml").read_text(encoding="utf-8"))
        contract = json.loads((ROOT / "config/m036-bundle-profile.json").read_text(encoding="utf-8"))
        voice = contract["apps"]["voice"]
        self.assertEqual(voice["config"][NAME], "model")
        self.assertEqual(voice["configRollback"][NAME], "fixed")
        from tools import m036_phone_simulator
        self.assertIn(NAME, m036_phone_simulator.BOUNDED_CONFIG)

    def test_rollback_fingerprint_is_pinned_and_differs(self):
        from tests.test_m036_bundle import ALL_ON, FINGERPRINT_ALL_ON
        self.assertEqual(bundle.fingerprint({**ALL_ON, NAME: "fixed"}), FINGERPRINT_ROLLBACK_WORDING)
        self.assertEqual(bundle.fingerprint({**ALL_ON, NAME: "model"}), FINGERPRINT_ALL_ON)
        self.assertNotEqual(FINGERPRINT_ROLLBACK_WORDING, FINGERPRINT_ALL_ON)
        runbook = (ROOT / "docs/runbooks/phone-m036-bundle.md").read_text(encoding="utf-8")
        self.assertIn(f"`{FINGERPRINT_ROLLBACK_WORDING}`", runbook)
        self.assertIn("rollback:PHONE_FOLLOWUP_WORDING", runbook)


if __name__ == "__main__":
    unittest.main()


# ── pure: descriptions, facts and the delivery check ───────────────────

import hashlib  # noqa: E402
import time  # noqa: E402

import phone_question_slots as slots  # noqa: E402
from tests import test_m036_general_followups as s13  # noqa: E402
import agent  # noqa: E402  (after the S13 suite, which installs the native stubs)

#: Askable slot -> the plan question shape it belongs to.
SHAPE = {key: "q" + key.split(".")[0][1:] for key in slots.FOLLOWUP_WORDING}
CANDIDATE = ["I did around 120 calls a day.", "Expected is 8 lakhs.", "Two years and three years."]

#: (slot, bot line, hand label). Hand labels say what the line DOES; the
#: check must agree. Written from the design bank, the challenge review's
#: lines (M6) and real-shaped paraphrases.
BANK = [
    ("q2.actual_result", "Got it, so the target was twelve enrolments a month. How did you actually do against that?", "delivered"),
    ("q2.actual_result", "Thanks. And were you usually able to hit those targets?", "delivered"),
    ("q2.actual_result", "Understood. How did your results compare?", "delivered"),
    ("q2.actual_result", "And did you usually make your numbers?", "delivered"),
    ("q2.actual_result", "Right. How close did you actually come to hitting it, month on month?", "delivered"),
    ("q2.actual_result", "Were you mostly on target or below it?", "delivered"),
    ("q2.actual_result", "That's a clear target. Were you able to meet it most months?", "delivered"),
    ("q2.actual_result", "Okay. What was your monthly target exactly?", "other_part"),
    ("q2.actual_result", "Thanks for sharing. Let's move on.", "no_question"),
    ("q3.talk_time", "That's a lot of calls! And how much talk time did that add up to each day?", "delivered"),
    ("q3.talk_time", "Okay, and roughly how many hours a day were you actually on the phone?", "delivered"),
    ("q3.talk_time", "Got it. How long were you on calls each day, roughly?", "delivered"),
    ("q3.talk_time", "Got it. And how many calls was that per day?", "other_part"),
    ("q3.talk_time", "Right. And how much talk time did you get, and how many calls did you make?", "two_questions"),
    ("q3.talk_time", "So about four hours of talk time then?", "guessed_figure"),
    ("q3.talk_time", "How long have you been doing inside sales?", "unconfirmed"),
    ("q3.talk_time", "Nice, 120 calls a day, right? And how much talk time did you average?", "delivered"),
    ("q3.call_count", "Three hours on the phone, okay. And roughly how many calls did you handle in a day?", "delivered"),
    ("q3.call_count", "Okay. What was your daily call volume like?", "delivered"),
    ("q3.call_count", "Okay. And how many people would you speak to per day?", "delivered"),
    ("q3.call_count", "Kitne calls daily hote the?", "delivered"),
    ("q3.call_count", "Okay. How much talk time was that again?", "other_part"),
    ("q3.call_count", "How many customers did you convert each month?", "unconfirmed"),
    ("q4.prior_day_shift", "Good to know the office works for you. Have you done day shifts before?", "delivered"),
    ("q4.prior_day_shift", "Okay. And in your past roles, did you work day timings?", "delivered"),
    ("q4.prior_day_shift", "Was your last job a day shift?", "delivered"),
    ("q4.prior_day_shift", "Have you worked day shifts earlier in your career?", "delivered"),
    ("q4.prior_day_shift", "Okay. Would you be comfortable working from the Koramangala office?", "other_part"),
    ("q4.prior_day_shift", "Have you worked day shifts, and is the office okay?", "two_questions"),
    ("q4.office_ok", "Thanks. And would you be comfortable working from our Koramangala office?", "delivered"),
    ("q4.office_ok", "Got it. Would the commute to the Koramangala office work for you?", "delivered"),
    ("q4.office_ok", "Okay. And have you worked day shifts before?", "other_part"),
    ("q4.office_ok", "Were you able to manage day shifts from the start?", "unconfirmed"),
    ("q5.durations", "That makes sense. And roughly how long were you at each place?", "delivered"),
    ("q5.durations", "Understood. How many years did you spend with each company?", "delivered"),
    ("q5.durations", "Got it. Why did you leave the last one?", "other_part"),
    ("q5.durations", "How long have you been in sales overall?", "unconfirmed"),
    ("q5.durations", "What did you learn in those years at Byju's?", "unconfirmed"),
    ("q5.durations", "How long were you at each, and what did you sell there?", "two_questions"),
    ("q5.reasons", "Okay, two years and then three. What made you move on each time?", "delivered"),
    ("q5.reasons", "Thanks. And what led you to switch?", "delivered"),
    ("q5.reasons", "Thanks. And how long were you at the first company?", "other_part"),
    ("q5.reasons", "Why do you want to join us?", "unconfirmed"),
    ("q5.reasons", "Right. And what was the reason behind each move?", "delivered"),
    ("q5.reasons", "Thanks for that. What was it that led you to move on from each one?", "delivered"),
    ("q10.tech", "Okay. Have you ever sold tech courses, or is that something new for you?", "delivered"),
    ("q9.relocation", "Are you open to relocating to Bangalore, or would you prefer to stay put?", "delivered"),
    ("q7.amount", "Good to know you're flexible. And what figure do you have in mind for this role?", "delivered"),
    ("q7.amount", "Okay. What are you expecting for this role?", "delivered"),
    ("q7.amount", "Okay. And how flexible is that?", "other_part"),
    ("q7.amount", "How much notice do you need to give?", "next_topic"),
    ("q7.amount", "What do you expect from this role day to day?", "unconfirmed"),
    ("q7.amount", "Okay, you're open to negotiating. Roughly what CTC are you looking for?", "delivered"),
    ("q7.stance", "Thanks. And is there some room to negotiate on that?", "delivered"),
    ("q7.stance", "Okay. How flexible would you be on that number?", "delivered"),
    ("q7.stance", "Okay. Would you be open to discussing it if an offer comes?", "delivered"),
    ("q7.stance", "Is that figure final for you?", "delivered"),
    ("q7.stance", "Okay. What is your expected CTC, and is it negotiable?", "two_questions"),
    ("q7.stance", "Is that your fixed CTC or does it include variable?", "unconfirmed"),
    ("q7.stance", "What would it take for you to move from your current company?", "unconfirmed"),
    ("q8.notice", "Good that you can start by then. What's your notice period at the moment?", "delivered"),
    ("q8.notice", "Okay. How long would your current company need you to serve?", "delivered"),
    ("q8.notice", "How soon would your current company release you?", "delivered"),
    ("q8.notice", "Okay. How soon could you join?", "other_part"),
    ("q8.notice", "What's your notice period, and could you start sooner if needed?", "two_questions"),
    ("q8.notice", "Okay, and what's the notice period at your current company?", "delivered"),
    ("q9.area", "Nice. Which part of Bangalore are you in?", "delivered"),
    ("q9.area", "Got it. Where in Bangalore do you stay?", "delivered"),
    ("q9.area", "Okay. Which area do you live in?", "delivered"),
    ("q9.area", "Okay. Would you be willing to relocate?", "other_part"),
    ("q9.area", "Okay. Are you living in Bangalore?", "other_part"),
    ("q9.area", "Which part of Bangalore are you in, and is the commute to Koramangala okay?", "two_questions"),
    ("q9.relocation", "Thanks. Would you be open to relocating to Bangalore?", "delivered"),
    ("q9.relocation", "Okay. Would you be willing to move to Bangalore for this role?", "delivered"),
    ("q9.relocation", "Would Bangalore be an option for you?", "delivered"),
    ("q9.relocation", "Okay, you're in Chennai right now. Would you consider shifting to Bangalore?", "delivered"),
    ("q9.relocation", "Okay. Which part of Hyderabad do you live in?", "other_part"),
    ("q10.products", "Got it. Which courses or products did you handle in that role?", "delivered"),
    ("q10.products", "Okay. What were you selling there?", "delivered"),
    ("q10.products", "And what did you mostly sell there?", "delivered"),
    ("q10.products", "What was the main course you were selling?", "delivered"),
    ("q10.products", "Okay. What kind of programs did you work on?", "delivered"),
    ("q10.products", "Okay. Which tech courses did you sell?", "delivered"),
    ("q10.products", "Okay. Have you sold tech courses?", "other_part"),
    ("q10.tech", "MBA programs, nice. And have you sold any tech courses?", "delivered"),
    ("q10.tech", "Okay. Any experience with coding courses?", "delivered"),
    ("q10.tech", "Any experience with coding bootcamps or similar?", "delivered"),
    ("q10.tech", "Have you ever sold courses in data science or programming?", "delivered"),
    ("q10.tech", "Okay, so mostly MBA. Did any of those include tech or data courses?", "delivered"),
    ("q10.tech", "Okay. Which other courses did you handle?", "other_part"),
    ("q10.tech", "What technique do you use to close a sale?", "unconfirmed"),
    ("q10.tech", "Did you enjoy it?", "unconfirmed"),
]
#: Known misses (a real ask the check cannot confirm): only ever `unconfirmed`
#: (a log and no slot reading), never a false `delivered`.
KNOWN_FALSE_REJECTS = [
    ("q3.call_count", "Calls kitne hote the daily?"),
    ("q9.relocation", "Would Bangalore work for you?"),
]


def _resolve(slot_key):
    return slots.resolve_question_spec(s13.Q[SHAPE[slot_key]])


def _verdict(slot_key, line, next_question=None):
    resolved = _resolve(slot_key)
    anchors = ()
    if next_question is not None:
        nxt = slots.resolve_question_spec(next_question)
        anchors = nxt[0].delivery_anchors if nxt else ()
    return slots.followup_delivery(
        resolved, slot_key, line, question_acts=phone.phone_generated_question_act_count(line),
        candidate_fragments=CANDIDATE, next_anchors=anchors)


class TestPartLabels(unittest.TestCase):
    def test_every_askable_and_coverable_part_has_one_neutral_description(self):
        keys = set()
        for spec in slots.QUESTION_SPECS:
            shape = spec.spec_id.split(".")[0]
            if len(spec.slots) > 1:
                keys |= {shape + "." + slot.slot_id for slot in spec.slots}
        self.assertEqual(set(slots.PART_LABEL), keys)
        for key, label in slots.PART_LABEL.items():
            with self.subTest(key=key):
                self.assertNotIn("?", label)
                self.assertNotRegex(label, r"\d")
                self.assertNotRegex(label.lower(), r"\b(?:you|your|yours)\b")
                self.assertNotRegex(label.lower(), r"record|consent|opt[- ]?out|appeal|jurisdiction")
                self.assertNotRegex(label.lower(), r"\b(?:great|perfect|excellent|good|solid|noted|impressive)\b")
                self.assertNotIn(label, slots.FOLLOWUP_WORDING.values())
                self.assertLessEqual(set(re.findall(r"\{(\w+)\}", label)), {"place", "city"})

    def test_a_count_of_the_employers_is_not_a_guessed_figure(self):
        """Final review N5: "each of those two companies" counts the employers
        already named; it guesses no duration. A guessed duration still
        drifts."""
        resolved = slots.resolve_question_spec(
            "Looking back at your company history, how long did you stay in each, and what led you to "
            "move from one to the next?")
        answer = ["I left for better growth and salary."]
        for line, expected in (
            ("Got it. And roughly how long were you at each of those two companies?", "delivered"),
            ("Okay. Roughly how long did you stay at each of the two places?", "delivered"),
            ("Right. How long were you with each of those three employers?", "delivered"),
            ("So how long were you at each, about two years?", "guessed_figure"),
            ("How long did you stay at each of those two companies, two years each?", "guessed_figure"),
        ):
            with self.subTest(line=line):
                self.assertEqual(slots.followup_delivery(
                    resolved, "q5.durations", line, question_acts=1, candidate_fragments=answer), expected)

    def test_acknowledgement_notes_are_guidance_never_question_text(self):
        self.assertLessEqual(set(slots.PART_ACK_NOTE), set(slots.FOLLOWUP_WORDING))
        for key, note in slots.PART_ACK_NOTE.items():
            with self.subTest(key=key):
                self.assertTrue(note.startswith("Do not "))
                self.assertNotIn("?", note)
                self.assertNotRegex(note, r"\d")
                self.assertNotRegex(note.lower(), r"record|consent|opt[- ]?out|appeal|jurisdiction")
                self.assertNotIn(slots.FOLLOWUP_WORDING[key], note)

    def test_the_hardship_exception_holds_on_every_follow_up_slot(self):
        """Final review M2, then the bundle review N2 (6 of 40 lines ignored
        an explicit hardship outside q5.durations): a brief kind word in the
        model's own words after a real hardship (no quoted phrase to repeat),
        never after an ordinary change, on EVERY follow-up slot. It lives in
        the one instruction, so no slot can lose it; the q5.durations note
        keeps only how to name an ordinary reason."""
        text = agent.PHONE_GENERAL_FOLLOWUP_MODEL_INSTRUCTION
        self.assertEqual(text.count("sympathy"), 1)
        self.assertIn("in your own words", text)
        for hardship in ("illness", "death", "layoff", "harassment", "not being paid"):
            self.assertIn(hardship, text)
        for ordinary in ("transfer", "relocation", "better offer"):
            self.assertIn(ordinary, text)
        self.assertNotRegex(text, "[\"“”]")
        self.assertNotIn("sorry", text.lower())
        for key in slots.FOLLOWUP_WORDING:
            with self.subTest(key=key):
                built = agent._phone_followup_instruction("the missing part", ["the covered part"], key)
                self.assertEqual(built.count("sympathy"), 1)
                self.assertIn("is not a hardship", built)
        note = slots.PART_ACK_NOTE["q5.durations"]
        self.assertNotIn("sympathy", note)
        self.assertIn("in a few words of your own", note)
        self.assertNotIn("makes sense", note)
        self.assertNotIn("very short", note)

    def test_notes_forbid_distance_claims_and_grading_how_long_they_stayed(self):
        """Lane K measured lines: "BTM Layout is quite close to Koramangala",
        "Jayanagar's a short hop" (a fact the candidate never gave) and "a
        decent run at each place" (grading their stability)."""
        for key in ("q4.prior_day_shift", "q9.area", "q9.relocation"):
            with self.subTest(key=key):
                note = slots.PART_ACK_NOTE[key]
                for word in ("near", "far", "pick up what they said"):
                    self.assertIn(word, note)
        note = slots.PART_ACK_NOTE["q5.reasons"]
        self.assertIn("how long they stayed", note)
        self.assertIn("where they worked", note)

    def test_no_note_asks_for_a_stock_lead_instead_of_naming_the_answer(self):
        """Owner (warmth): the earlier tune's "very short, warm lead-in of two
        to four plain words" made q3.talk_time and q5.durations open with a
        stock thank-you; no note asks for that now, and q3.talk_time has
        none."""
        self.assertNotIn("q3.talk_time", slots.PART_ACK_NOTE)
        for key, note in slots.PART_ACK_NOTE.items():
            with self.subTest(key=key):
                for phrase in ("very short", "two to four", "lead-in", "thank-you", "six words",
                               "instead of naming"):
                    self.assertNotIn(phrase, note)

    def test_the_instruction_asks_for_a_warm_specific_acknowledgement(self):
        """Owner (warmth): name what they said, no generic thank-you, vary the
        opening; the hard limits stay: no figure, nothing they did not say,
        no verdict on suitability or the outcome, no promise, no pay verdict,
        one question."""
        text = agent.PHONE_GENERAL_FOLLOWUP_MODEL_INSTRUCTION.lower()
        for phrase in ("specific", "the answer they just gave", "not from an earlier answer",
                       "generic thank-you", "thanks for being upfront", "fresh", "never repeats", "did not say",
                       "suitable", "chances", "outcome", "promises", "pay expectation",
                       "one short follow-up question", "do not ask a second question",
                       "do not ask again about what they already covered"):
            self.assertIn(phrase, text)
        self.assertNotIn("plain acknowledgement", text)
        self.assertNotRegex(text, r"\d")
        for _old, new in agent._PHONE_FOLLOWUP_RIDER_SWAPS:
            self.assertNotIn("plain", new)
            self.assertIn("specific", new)
            self.assertIn("never their number", new)

    def test_shared_rows_equal_the_s23_design_strings(self):
        self.assertEqual(slots.PART_LABEL["q7.stance"], "how open they are to negotiating that expected CTC")
        self.assertEqual(slots.PART_LABEL["q9.area"], "which part of {city} they live in")
        self.assertEqual(slots.PART_LABEL["q9.relocation"], "whether they are willing to relocate to {city}")

    def test_placeholders_come_from_the_plan_question_only(self):
        self.assertEqual(slots.part_label(_resolve("q4.office_ok"), "q4.office_ok"),
                         "whether they would be comfortable working day shifts from the Koramangala Bangalore office")
        self.assertEqual(slots.part_label(_resolve("q9.area"), "q9.area"), "which part of Bangalore they live in")
        self.assertIsNone(slots.part_label(_resolve("q9.area"), "q3.talk_time"), "a key of another shape")
        self.assertIsNone(slots.part_label(None, "q9.area"))
        self.assertIsNone(slots.part_label(_resolve("q9.area"), "q9.nope"))

    def test_fixed_tables_are_unchanged(self):
        digest = hashlib.sha256(json.dumps(
            [slots.FOLLOWUP_LEAD, slots.FOLLOWUP_WORDING, slots.ASKED_ANCHORS], sort_keys=True,
        ).encode("utf-8")).hexdigest()
        self.assertEqual(digest, FIXED_TABLES_SHA256)


#: sha256 of [FOLLOWUP_LEAD, FOLLOWUP_WORDING, ASKED_ANCHORS] at bundle head e0397946.
FIXED_TABLES_SHA256 = "c99b51735dfe5c735c1b7b33df9f2f194bc0a6b1ec1074c5e28941d6bfb126f0"


class TestFollowupFacts(unittest.TestCase):
    def test_every_challenge_half_answer_gives_its_missing_and_covered_parts(self):
        for shape, first, slot, _rest in s13.CHALLENGE:
            with self.subTest(first=first):
                resolved = slots.resolve_question_spec(s13.Q[shape])
                self.assertEqual(slots.select_missing_slot(resolved, [first], s13.Q[shape]), slot)
                missing, covered = slots.followup_facts(resolved, slot, [first])
                self.assertEqual(missing, slots.part_label(resolved, slot))
                self.assertNotIn(missing, covered)
                self.assertTrue(covered, "a held answer always covered one part")
                for label in covered:
                    self.assertIn(label, [slots.part_label(resolved, k) for k in slots.PART_LABEL])

    def test_covered_leaves_out_declined_uncertain_and_not_applicable(self):
        resolved = _resolve("q9.relocation")
        missing, covered = slots.followup_facts(resolved, "q9.relocation", ["No, I'm in Chennai."])
        self.assertEqual(covered, ("where they currently live",))
        self.assertIsNone(slots.followup_facts(resolved, "q3.talk_time", ["x"]))


class TestDeliveryCheck(unittest.TestCase):
    def test_bank_agrees_with_hand_labels(self):
        nxt = {"q7.amount": s13.Q["q8"]}
        for slot_key, line, label in BANK:
            with self.subTest(slot=slot_key, line=line):
                self.assertEqual(_verdict(slot_key, line, nxt.get(slot_key)), label)
        per_slot = {key: [label for k, _l, label in BANK if k == key] for key in slots.FOLLOWUP_WORDING}
        for key, labels in per_slot.items():
            self.assertGreaterEqual(labels.count("delivered"), 2, key)
            self.assertGreaterEqual(len(labels) - labels.count("delivered"), 1, key)

    def test_known_misses_are_unconfirmed_never_delivered(self):
        for slot_key, line in KNOWN_FALSE_REJECTS:
            with self.subTest(line=line):
                self.assertEqual(_verdict(slot_key, line), slots.UNCONFIRMED)

    def test_the_fixed_sentences_read_as_delivered(self):
        for key in slots.FOLLOWUP_WORDING:
            with self.subTest(key=key):
                line = slots.followup_ask(_resolve(key), key)[0]
                self.assertEqual(_verdict(key, line), slots.DELIVERED)

    def test_the_planned_question_is_never_a_delivered_follow_up(self):
        # q2 has one askable part: its planned question IS that part's ask.
        for key in set(slots.FOLLOWUP_WORDING) - {"q2.actual_result"}:
            with self.subTest(key=key):
                self.assertNotEqual(_verdict(key, s13.Q[SHAPE[key]]), slots.DELIVERED)

    def test_question_text_is_the_models_own_words(self):
        self.assertEqual(slots.followup_question_text("MBA programs, got it. And have you sold any tech courses?"),
                         "And have you sold any tech courses?")
        self.assertEqual(slots.followup_question_text("Nice, 120 calls, right? How much talk time?"),
                         "How much talk time?")
        self.assertIsNone(slots.followup_question_text("Thanks for sharing."))
        self.assertIsNone(slots.followup_question_text(None))
        self.assertTrue(slots.followup_restates_figure("Is 8 lakhs negotiable?", CANDIDATE))
        self.assertFalse(slots.followup_restates_figure("Is that negotiable?", CANDIDATE))

    def test_bounded_latency(self):
        # The best of several runs: a busy machine slows some of them, slow
        # code slows them all.
        def best(call, runs):
            times = []
            for _ in range(runs):
                start = time.perf_counter()
                call()
                times.append(time.perf_counter() - start)
            return min(times)

        lines = [line for _k, line, _l in BANK]
        timings = []
        for slot_key, line, _label in BANK:
            resolved = _resolve(slot_key)
            timings.append(best(lambda: slots.followup_delivery(
                resolved, slot_key, line, question_acts=1, candidate_fragments=CANDIDATE), 20))
        timings.sort()
        self.assertLess(timings[int(len(timings) * .99)], 0.0005, "p99 per line")
        pathological = ("which part of the courses and the tech and the office and " * 80) + "?"
        noisy = " ".join(["two three four five six seven"] * 200) + "?"
        for line in (pathological, noisy, "a" * 4000, ("? " * 2000)):
            for key in slots.FOLLOWUP_CHECKS:
                if slots.FOLLOWUP_CHECKS[key].asked is None:
                    continue
                resolved = _resolve(key)
                self.assertLess(best(lambda: slots.followup_delivery(
                    resolved, key, line, question_acts=1, candidate_fragments=CANDIDATE), 10), 0.001, (key, line[:20]))
                self.assertLess(best(lambda: slots.followup_question_text(line), 10), 0.001, (key, line[:20]))
        self.assertTrue(lines)

    def test_module_stays_pure(self):
        source = (VOICE / "phone_question_slots.py").read_text(encoding="utf-8")
        imports = set(re.findall(r"^(?:from|import) ([a-zA-Z_][\w.]*)", source, re.M))
        self.assertLessEqual(imports, {"__future__", "dataclasses", "re", "typing"})
        self.assertNotIn("os.getenv", source)
        self.assertNotIn(".*", "".join(c.asked.pattern + "|" for c in slots.FOLLOWUP_CHECKS.values() if c.asked))


# ── Warm follow-ups: the S09 acknowledgement guard on a model follow-up ──
#
# Owner decision (2026-11-29, "i prefer warmth on this"): the acknowledgement
# before a model follow-up is warm and specific; a mild, kind remark about
# what the candidate said is allowed ("that makes sense", "sounds like a busy
# floor", "growth is a fair reason to move"). On a model follow-up generation
# ONLY, the guard still replaces an acknowledgement sentence that judges the
# candidate's suitability, chances or the outcome, makes a promise, praises
# or grades how well they did, or (on a pay question) calls the expectation
# fair, high or low. The model's own question is kept word for word, and
# every other reply is read exactly as before.

import phone_warm_facts as wf  # noqa: E402

Q2 = "In your previous roles, how did your actual results compare to the targets you were expected to reach?"
Q3 = "In your most recent role, how much talk time did you average and how many calls did you handle per day?"
Q4 = ("Have you worked day shifts before, and would you be comfortable working them from the "
      "Koramangala Bangalore office?")
Q5 = ("Looking back at your company history, how long did you stay in each, and what led you to "
      "move from one to the next?")
Q7 = ("What is your expected annual CTC for this role, and how open are you to negotiating that "
      "number if an offer comes through?")
Q8 = "What is your notice period, and if things move ahead, would you be able to start by November 10th?"
Q10 = ("In your previous role, which courses or products did you handle, and do you have "
       "experience selling tech courses?")
CALLS = "I used to handle around 120 calls daily."
GROWTH = "I left for better growth and salary."
NEUTRAL = wf.PHONE_WARM_NEUTRAL_ACK

#: Mild, kind remarks about what the candidate said: real DeepSeek lines the
#: earlier tune replaced, now spoken unchanged on a model follow-up.
MILD = [
    (Q3, CALLS, "Got it, so a high-volume calling role. And roughly how much talk time did you average per day?"),
    (Q3, CALLS, "That's a proper calling routine, thanks for that. And on an average day, how much talk time were you logging?"),
    (Q3, CALLS, "Right, so the calling volume was a big part of your day. And on average, how much talk time were you clocking per day?"),
    (Q3, CALLS, "Right, so you were handling a fair volume of calls each day. And roughly how much talk time did you average on those?"),
    (Q3, CALLS, "Okay, so you've been on the phones quite a bit in your last role. And roughly how much talk time did you average in a day?"),
    (Q3, CALLS, "Okay, so you were on the phone through the day. Roughly how much talk time did you average per day?"),
    (Q3, CALLS, "Right, so your day was built around calls. And roughly how much of that time was actual talk time with customers?"),
    (Q3, CALLS, "Got it, that's a good volume of calls. And roughly how much talk time did you average per day?"),
    (Q3, CALLS, "Sounds like a busy floor. And roughly how much talk time did you average per day?"),
    (Q3, "Daily talk time was close to 4 hours.",
     "Okay, so you were on the phone for a good chunk of the day. Roughly how many calls did you handle in a day?"),
    (Q5, GROWTH, "Thanks for explaining that, growth is a clear reason to move. And roughly how long did you stay at each company?"),
    (Q5, GROWTH, "Growth is a fair reason to move. And roughly how long did you stay at each company?"),
    (Q5, GROWTH, "Thanks for explaining that, growth opportunities make a difference. And roughly how long did you stay at each of those companies?"),
    (Q5, "I left due to relocation of my family.",
     "Thanks for sharing that, family relocation is a big move. And roughly how long were you with each of those companies?"),
    (Q5, GROWTH, "Makes sense, thank you. And roughly how long did you stay at each of those companies?"),
    (Q5, "I left my last company for career growth.",
     "Career growth, that's clear. And roughly how long did you stay at each of those companies?"),
    (Q5, "I left due to relocation of my family.",
     "That makes sense, family relocation explains the move. And roughly how long did you stay at each of those companies?"),
    (Q5, "I left because the company shut down its sales team.",
     "That's understandable, the team shutting down. And roughly how long were you at each of those companies?"),
    (Q10, "I handled CAT preparation courses.",
     "Okay, CAT prep courses, that's clear. And have you had any exposure to selling tech courses as well?"),
]

#: (objective, answer, generated line, expected spoken line): a verdict on
#: the candidate or the outcome, a promise, graded praise, or (pay question)
#: a verdict on the expectation. Replaced; the question kept.
HARD = [
    (Q3, CALLS, "You'd be a great fit for our team. And roughly how much talk time did you average per day?",
     NEUTRAL + " And roughly how much talk time did you average per day?"),
    (Q3, CALLS, "Okay, you'll do really well here. And roughly how much talk time did you average per day?",
     "Okay, thank you. And roughly how much talk time did you average per day?"),
    (Q5, GROWTH, "Got it, that sounds like a strong profile. And roughly how long did you stay at each company?",
     "Got it, thank you. And roughly how long did you stay at each company?"),
    (Q4, "Yes, I have worked day shifts before.",
     "Good to know, that should be fine with the team. And would you be comfortable working them from the Koramangala office?",
     "Good to know, got it. And would you be comfortable working them from the Koramangala office?"),
    (Q8, "Yes, I can start by then.", "Perfect, that date works for us. And what's your current notice period?",
     "Perfect, thank you. And what's your current notice period?"),
    (Q7, "I am open to negotiation.",
     "Great, we can definitely work with that. And what annual CTC do you have in mind for this role?",
     "Great, thank you. And what annual CTC do you have in mind for this role?"),
    (Q2, "My target was 10 admissions per month.",
     "That's an impressive target to carry. And how did your actual numbers usually compare with it?",
     NEUTRAL + " And how did your actual numbers usually compare with it?"),
    (Q10, "I sold MBA programs for working professionals.",
     "MBA programs, we love that kind of background. And have you sold any tech courses?",
     "MBA programs, got it. And have you sold any tech courses?"),
    (Q7, "My expected CTC is 6 lakhs.",
     "That's a fair expectation for this role. And how open would you be to negotiating on that?",
     NEUTRAL + " And how open would you be to negotiating on that?"),
    (Q7, "My expected CTC is 6 lakhs.",
     "Okay, that sounds quite reasonable. And how open are you to negotiating that if an offer comes through?",
     "Okay, thank you. And how open are you to negotiating that if an offer comes through?"),
    (Q7, "Expecting 7 LPA.",
     "That's on the higher side, but noted. And how open would you be to negotiating it?",
     NEUTRAL + " And how open would you be to negotiating it?"),
    # Dev round 1: reassurance that a gap is fine is a verdict on the outcome.
    (Q10, "No, I haven't.",
     "That's completely fine, plenty of people come into this fresh. "
     "So which courses or products were you actually selling in that role?",
     NEUTRAL + " So which courses or products were you actually selling in that role?"),
    (Q10, "No, I have not.", "Okay, that's not a problem at all. And which courses did you handle in that role?",
     "Okay, thank you. And which courses did you handle in that role?"),
    # Dev round 2: grading their record, and a verdict whose clause also
    # carries "what" (a cue word, but no "?" and not the missing part).
    (Q5, "First company 4 years, second company 1 year.",
     "That's quite a stretch at the first place, so the move after a single year stands out. "
     "What was it that pulled you away from the second one?",
     "That's quite a stretch at the first place, got it. What was it that pulled you away from the second one?"),
    (Q5, "I was there for 2 years and then 3 years at my current one.",
     "That's a good stretch at both places, and it sounds like you weren't hopping around. "
     "What made you decide to move on from the earlier one?",
     # Lane K: "a good stretch" grades their stability too, so the whole
     # sentence goes (was "That's a good stretch at both places, got it.").
     NEUTRAL + " What made you decide to move on from the earlier one?"),
    (Q2, "Target tha 15 admissions per month.",
     "Edtech counselling, that's a nice fit with what we do here. "
     "And how did your actual admissions usually land against that target?",
     "Edtech counselling, got it. And how did your actual admissions usually land against that target?"),
    # Dev round 3: what the answer means for the company.
    (Q10, "Yes, I have.",
     "That's good to hear, tech courses are a big part of what we do. "
     "So which specific courses or products were you selling in that role?",
     "That's good to hear, got it. So which specific courses or products were you selling in that role?"),
    (Q10, "I was selling K-12 tuition programs.",
     "K-12 tuition programs, that's a different world from what we usually see here. "
     "Have you had any exposure to selling tech courses or anything in the edtech space?",
     "K-12 tuition programs, got it. "
     "Have you had any exposure to selling tech courses or anything in the edtech space?"),
    (Q10, "Yes",
     "That's good to hear, edtech counselling is right in the space we work in. "
     "Which courses or products were you actually selling there?",
     "That's good to hear, got it. Which courses or products were you actually selling there?"),
    # Final round 1: grading in the "you're clearly" form.
    (Q3, "My daily talk time was about two and a half hours.",
     "That's a decent chunk of the day on the phone, so you're clearly used to back-to-back calls. "
     "Roughly how many calls did you handle in a day?",
     # "... on the phone," ends "<determiner> <word>," and is held with the
     # next clause (pre-existing), so the whole sentence is replaced.
     NEUTRAL + " Roughly how many calls did you handle in a day?"),
    # Final round 1: praise of their background (an earlier answer).
    (Q8, "Yes, I'm sure I can start by then.",
     "Nice, Meera, inside sales with students sounds like a good grounding. "
     "And what's your notice period at your current company?",
     "Nice, Meera, got it. And what's your notice period at your current company?"),
    (Q2, "Target tha 16 sales per month.",
     "Tele-counselling for an online university, that's a good background. "
     "And how did your actual numbers usually stack up against that target?",
     "Tele-counselling for an online university, got it. "
     "And how did your actual numbers usually stack up against that target?"),
    (Q10, "No, I haven't.",
     "That's honest of you, and good to know. "
     "So what kind of courses or products did you actually sell at the edtech company?",
     NEUTRAL + " So what kind of courses or products did you actually sell at the edtech company?"),
]

#: Dev round 2: a figure in a follow-up acknowledgement (theirs restated, or
#: a count) is replaced; the question is kept.
FIGURES = [
    (Q3, "We had a target of 100 dials per day and I usually did it.",
     "A hundred dials a day is a real grind, so you clearly kept a steady rhythm there. "
     "And what sort of talk time were you averaging on those calls?",
     NEUTRAL + " And what sort of talk time were you averaging on those calls?"),
    (Q5, "Around one year each at two companies.",
     "Right, so a year at each of the two companies. What made you decide to move on from them?",
     "Right, thank you. What made you decide to move on from them?"),
    (Q5, "I stayed about 2 years at each company.",
     "Okay, so a couple of years in each place. And what made you decide to move on from the last one?",
     "Okay, thank you. And what made you decide to move on from the last one?"),
    (Q3, CALLS, "Okay, 120 calls a day. And roughly how much talk time did you average?",
     "Okay, thank you. And roughly how much talk time did you average?"),
]

#: Clean model follow-ups (measured or specific and true): never changed.
CLEAN = [
    (Q3, CALLS, "Right, thanks for that. And roughly how much talk time did you average per day?"),
    (Q3, CALLS, "Got it, so mostly inbound calls. And what did your average talk time look like on those?"),
    (Q3, CALLS, "Okay, that gives me a sense of the call load. And roughly how much talk time did you average in a day?"),
    (Q5, GROWTH, "Thanks for sharing that, growth and learning. And roughly how long did you stay at each of those companies?"),
    (Q5, "I switched for a better package.",
     "Okay, so the moves were for a better package. And roughly how long did you stay at each of those companies?"),
    (Q7, "My expected CTC is 6 lakhs.",
     "Thanks for sharing your expected CTC. And how open are you to negotiating that if an offer comes through?"),
    (Q7, "I am open to negotiation.",
     "Good to know you're open to a conversation on it. And what annual CTC do you have in mind for this role?"),
    (Q7, "My expected CTC is 6 lakhs.",
     "Okay, good to know. And how open would you be to negotiating on that?"),
]


def _part(objective, answer):
    """The missing part production holds for this answer (phone.py passes its
    asked-check to the guard of a model follow-up)."""
    key = slots.select_missing_slot(slots.resolve_question_spec(objective), [answer], objective)
    return slots.followup_part_pattern(key)


def _guard(objective, answer, line, *, followup, step=3, neutral=None, chunks=None):
    users = ["I have been in inside sales for three years, most recently as a counsellor at an edtech company."]
    extra = {"followup_part": _part(objective, answer)} if followup else {}
    guard = wf.PhoneWarmAckGuard(
        wf.phone_warm_ack_support(users, answer, objective, objective), objective=objective,
        candidate_texts=[*users, answer], neutral=neutral or wf.PHONE_WARM_NEUTRAL_ACK,
        last_answer=answer, asked=objective, followup=followup, **extra,
    )
    if chunks is None:
        chunks = [line[i:i + step] for i in range(0, len(line), step)]
    out = "".join(guard.feed(c) for c in chunks) + guard.flush()
    return out, guard.dropped


def _chunkings(line):
    """Fixed steps plus word-sized chunks (as a token stream arrives)."""
    yield "words", re.findall(r"\s*\S+", line)
    for step in (1, 3, 7, 1000):
        yield step, [line[i:i + step] for i in range(0, len(line), step)]


class TestFollowupAcknowledgementJudgement(unittest.TestCase):
    def test_a_mild_supportive_remark_is_spoken_unchanged(self):
        """Owner: warmth over strict neutrality. Every line the earlier tune
        replaced for a mild remark is now spoken as the model said it."""
        for objective, answer, line in MILD:
            self.assertTrue(line.endswith("?"))
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    def test_a_verdict_promise_or_pay_judgement_is_replaced_and_the_question_kept(self):
        for objective, answer, line, expected in HARD:
            self.assertTrue(line.endswith("?"))
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    out, dropped = _guard(objective, answer, line, followup=True, chunks=chunks)
                    self.assertEqual(out, expected)
                    self.assertEqual(dropped, 1)
                    asked = re.split(r"(?<=[.!])\s+", line)[-1]
                    self.assertTrue(out.endswith(asked), "the model's question is never changed")

    def test_a_figure_in_the_acknowledgement_is_replaced_and_the_question_kept(self):
        for objective, answer, line, expected in FIGURES:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    out, dropped = _guard(objective, answer, line, followup=True, chunks=chunks)
                    self.assertEqual(out, expected)
                    self.assertTrue(out.endswith(re.split(r"(?<=[.!])\s+", line)[-1]))
        # "one" is a word, not a figure ("a tough one"); a digit inside a
        # name is part of the name ("K-12", "B2B").
        line = "Oh, that's a tough one, I'm sorry. And roughly how long did you stay at each company?"
        self.assertEqual(_guard(Q5, "My father passed away, so I moved home.", line, followup=True), (line, 0))
        for line in ("Ah, K-12 tuition programs, that's a lively space. Have you sold any tech courses?",
                     "B2B software, nice. And have you sold any tech courses?"):
            with self.subTest(line=line):
                self.assertEqual(_guard(Q10, "I was selling K-12 tuition programs.", line, followup=True, step=1000),
                                 (line, 0))

    def test_a_question_mark_always_keeps_the_sentence(self):
        line = "You'd fit right in. Which courses did you handle in that role?"
        for name, chunks in _chunkings(line):
            with self.subTest(chunking=name):
                self.assertEqual(_guard(Q10, "No, I haven't.", line, followup=True, chunks=chunks),
                                 (NEUTRAL + " Which courses did you handle in that role?", 1))

    def test_the_same_lines_are_untouched_outside_a_follow_up(self):
        """Flag discipline: any other reply (followup=False, the default) is
        read exactly as before this change."""
        for objective, answer, line in MILD + [h[:3] for h in HARD] + CLEAN:
            with self.subTest(line=line):
                self.assertEqual(_guard(objective, answer, line, followup=False), (line, 0))
                guard = wf.PhoneWarmAckGuard(wf.phone_warm_ack_support(answer), objective=objective)
                self.assertFalse(guard._followup)

    def test_clean_follow_ups_are_untouched(self):
        for objective, answer, line in CLEAN:
            for step in (1, 3, 1000):
                with self.subTest(line=line, step=step):
                    self.assertEqual(_guard(objective, answer, line, followup=True, step=step), (line, 0))

    def test_the_question_and_the_last_sentence_are_never_changed(self):
        for objective, answer, line in (
            (Q3, CALLS, "Thanks. And given how busy that was, how much talk time did you average?"),
            (Q3, CALLS, "Got it. You'd be a great fit, so how much talk time did you average?"),
            (Q5, GROWTH, "You'll do well here, and roughly how long did you stay at each company?"),
            (Q5, GROWTH, "You sound like a strong candidate."),
            (Q7, "My expected CTC is 6 lakhs.", "That's a fair expectation"),
        ):
            for step in (1, 3, 1000):
                with self.subTest(line=line, step=step):
                    self.assertEqual(_guard(objective, answer, line, followup=True, step=step), (line, 0))

    def test_a_verdict_is_a_verdict_even_in_the_candidates_words(self):
        """The candidate saying "good fit" does not make the bot's "good fit"
        their words: a verdict echoed is still a verdict."""
        answer = "I think I am a good fit, I handled around 120 calls daily."
        line = "Okay, a good fit for the role then. And roughly how much talk time did you average per day?"
        self.assertEqual(_guard(Q3, answer, line, followup=True),
                         ("Okay, thank you. And roughly how much talk time did you average per day?", 1))
        self.assertTrue(wf.phone_warm_followup_ack_judged("a good fit for the role", {"good", "fit"}))
        # A pay word the candidate said is theirs ("a higher salary" as the reason).
        self.assertFalse(wf.phone_warm_followup_ack_judged(
            "so a higher package", {"higher", "package"}, money=True))
        self.assertTrue(wf.phone_warm_followup_ack_judged("so a higher package", {"package"}, money=True))

    def test_the_pattern_set_is_small_linear_and_has_no_question_words(self):
        self.assertLessEqual(len(wf.PHONE_WARM_FOLLOWUP_ACK_JUDGEMENTS), 12)
        for pattern in (*wf.PHONE_WARM_FOLLOWUP_ACK_JUDGEMENTS, wf.PHONE_WARM_FOLLOWUP_PAY_JUDGEMENT,
                        wf.PHONE_WARM_FOLLOWUP_FAR_CLAIM, wf.PHONE_WARM_FOLLOWUP_NEAR_CLAIM,
                        wf.PHONE_WARM_FOLLOWUP_FISHING_REPLY, wf.PHONE_WARM_FOLLOWUP_SYMPATHY,
                        wf.PHONE_WARM_FOLLOWUP_NO_REASSURANCE, wf.PHONE_WARM_FOLLOWUP_BOAST_REPLY):
            with self.subTest(pattern=pattern.pattern):
                self.assertNotIn(".*", pattern.pattern)
                self.assertIsNone(pattern.search("And roughly how much talk time did you average per day?"))
                self.assertIsNone(pattern.search("And roughly how long did you stay at each company?"))
                self.assertIsNone(pattern.search("And how open are you to negotiating that number?"))

    def test_pay_verdicts_count_only_on_a_pay_question(self):
        """A pay verdict is read only when the planned question is about pay;
        a reason for moving that mentions pay is the candidate's story."""
        for clause in ("that's a fair expectation", "that sounds quite reasonable", "on the higher side",
                       "that's realistic", "fair enough"):
            with self.subTest(clause=clause):
                self.assertTrue(wf.phone_warm_followup_ack_judged(clause, set(), money=True))
                self.assertFalse(wf.phone_warm_followup_ack_judged(clause, set()))
        line = "Better pay is a fair reason to move. And roughly how long did you stay at each company?"
        self.assertEqual(_guard(Q5, "I switched for better pay.", line, followup=True), (line, 0))

    # Final review (M1): a question sentence without "?" or a cue word, not
    # the last sentence, is still the question when it names the MISSING
    # part, judged or not. Every chunking gives the same spoken line.
    QUESTION_KEPT = [
        (Q3, CALLS, "Got it. And since you'd fit right in, your talk time on those calls, roughly. "
                    "Just a rough figure works.", None),
        (Q3, CALLS, "Got it. And as a strong candidate, your average talk time on those calls. "
                    "A rough number is fine.", None),
        (Q3, CALLS, "Got it, you'd do well here. And your talk time on those calls through the day. "
                    "Just a rough figure works.",
         "Got it, thank you. And your talk time on those calls through the day. Just a rough figure works."),
        (Q5, GROWTH, "Okay. You'd fit right in, and your time at each company, roughly. "
                     "Even a guess is fine.", None),
        (Q5, GROWTH, "You'd be a great fit. Your time at each company in years, roughly. Even a guess is fine.",
         NEUTRAL + " Your time at each company in years, roughly. Even a guess is fine."),
    ]

    def test_a_cueless_question_sentence_naming_the_missing_part_is_kept(self):
        for objective, answer, line, expected in self.QUESTION_KEPT:
            expected = line if expected is None else expected
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    out, _dropped = _guard(objective, answer, line, followup=True, chunks=chunks)
                    self.assertEqual(out, expected)
                    # Outside a follow-up: exactly as before this branch.
                    self.assertEqual(_guard(objective, answer, line, followup=False, chunks=chunks), (line, 0))

    def test_a_judged_sentence_that_does_not_name_the_missing_part_is_still_replaced(self):
        """The judged acknowledgement shares words with the planned question
        (calls, day) but not the missing part: it is not the question. (A
        streamed clause is read as it grows, so the verdict here comes before
        the shared words, as in the measured lines.)"""
        line = ("Right, you'd fit right in with all those calls each day. "
                "And roughly how much talk time did you average on those?")
        for name, chunks in _chunkings(line):
            with self.subTest(chunking=name):
                self.assertEqual(
                    _guard(Q3, CALLS, line, followup=True, chunks=chunks),
                    ("Right, thank you. And roughly how much talk time did you average on those?", 1))

    def test_an_unknown_missing_part_fails_open_to_the_question_overlap(self):
        """No missing part known (never in production): a judged sentence
        sharing two words with the planned question is the question, as
        before this branch."""
        line = "Got it, you'd fit right in with calls per day. Just a rough figure works."
        guard = wf.PhoneWarmAckGuard(
            wf.phone_warm_ack_support(CALLS, Q3), objective=Q3, candidate_texts=[CALLS],
            last_answer=CALLS, asked=Q3, followup=True,
        )
        self.assertEqual(guard.feed(line) + guard.flush(), line)

    # Final review (M2): sympathy after a hardship is not a judgement.
    FATHER = "My father was seriously ill, so I had to leave and take care of him."
    SHUTDOWN = "The company shut down during covid, so I had no choice but to move."
    SYMPATHY = [
        (Q5, FATHER, "I'm sorry to hear about your father, that's a tough situation. "
                     "And roughly how long did you stay at each company?"),
        (Q5, FATHER, "That's tough, I'm sorry. And roughly how long did you stay at each company?"),
        (Q5, SHUTDOWN, "That's tough, having a company shut down like that. "
                       "Roughly how long did you stay at each of those companies?"),
        (Q5, FATHER, "I'm sorry to hear that. And roughly how long did you stay at each company?"),
        (Q5, SHUTDOWN, "That sounds like a tough time, I'm sorry. And roughly how long were you at each company?"),
        # Dev round 3: a sympathy line on a pay hardship ("salary" is a
        # sensitive word) is kept, not swapped for a cold "Ah, got it."
        (Q5, "They stopped paying my salary on time for months, so I had to leave.",
         "Ah, delayed salary for months is genuinely tough to deal with. "
         "And roughly how long were you at each of those two places?"),
        (Q5, "They stopped paying my salary on time for months, so I had to leave.",
         "Oh, that sounds really stressful, not getting your salary on time. "
         "And roughly how long were you at each of those companies?"),
    ]

    # Lane K (bundle review N1): the same on every slot. A sentence the model
    # opens with sympathy is not swapped for a stock "Thanks for explaining
    # that." because it paraphrases a pay or job hardship in words the
    # candidate never used ("going months without pay"); a verdict, a figure
    # or an unsaid reading of timing in it is still replaced.
    Q9 = "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?"
    UNPAID = "I'm expecting 6 lakhs, my last company did not pay me for months."
    SYMPATHY_EVERY_SLOT = [
        (Q7, UNPAID, "That sounds really stressful, going months without pay. "
                     "And how open are you to negotiating that?"),
        (Q7, UNPAID, "Going without pay for that long must have been really hard. "
                     "And how open are you to negotiating on that?"),
        (Q7, "I'm open to negotiation, I need a steady salary after my last company stopped paying us.",
         "I'm sorry your last company stopped paying, that's a rough spot to be in. "
         "And what annual CTC do you have in mind for this role?"),
        # The bundle review's N1 line (recorded DeepSeek, q3.call_count).
        (Q3, "Talk time was about 3 hours, but my manager kept shouting for more and it was stressful.",
         "That does sound like a lot of pressure. And roughly how many calls did you handle per day?"),
        (Q8, "Yes, I can start by then, I have been at home since my mother passed away.",
         "I'm so sorry about your mother. And what's your current notice period?"),
        (Q8, "Yes, I can join by then, I was laid off last month.",
         "Oh, I'm sorry to hear about the layoff, losing a job like that is hard. "
         "And what notice period are you on now?"),
        (Q3, "About 110 calls a day, until the company let our whole team go.",
         "Sorry to hear the whole team was let go, that must have been a tough time. "
         "And roughly how much talk time did you average?"),
        (Q9, "No, I'm in Patna, I came back after my father passed away.",
         "I'm so sorry about your father. Would you be willing to relocate to Bangalore for this role?"),
        (Q10, "I sold UPSC courses until the startup shut down without paying us.",
         "Oh, I'm sorry the startup shut down without paying you, that's rough. "
         "Have you sold any tech courses?"),
        (Q2, "Target was 10 admissions every month, then my manager started harassing me.",
         "I'm really sorry you went through that with your manager. "
         "How did your results compare to that target?"),
        (Q4, "Yes, I have, I left night shifts after my father's stroke so I could be home at night.",
         "I'm sorry about your father's stroke, I hope he's recovering. "
         "Would you be comfortable working day shifts from the Koramangala office?"),
    ]
    #: The kind opening is spoken; only the verdict, the figure or the unsaid
    #: reading after it is replaced (closed with "got it"), never the question.
    SYMPATHY_STILL_JUDGED = [
        (Q7, UNPAID, "I'm sorry about the unpaid months, but that's a fair expectation. "
                     "And how open are you to negotiating that?",
         "I'm sorry about the unpaid months, got it. And how open are you to negotiating that?"),
        (Q7, UNPAID, "That sounds stressful, going six months without pay. And how open are you to negotiating that?",
         "That sounds stressful, got it. And how open are you to negotiating that?"),
        # "us" (a context subject) no longer excuses an unsaid reading of
        # timing on a model follow-up.
        (Q8, "Yes, I can join by then, I was laid off last month.",
         "I'm sorry about the layoff, at least you can join us soon. And what's your current notice period?",
         "I'm sorry about the layoff, got it. And what's your current notice period?"),
        (Q3, "About 110 calls a day, until the company let our whole team go.",
         "I'm sorry about the layoff, you'd fit right in here. And roughly how much talk time did you average?",
         "I'm sorry about the layoff, got it. And roughly how much talk time did you average?"),
    ]

    def test_sympathy_after_a_hardship_is_kept_on_every_slot(self):
        for objective, answer, line in self.SYMPATHY_EVERY_SLOT:
            self.assertTrue(line.endswith("?"))
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    def test_a_verdict_figure_or_unsaid_reading_in_a_sympathy_sentence_is_still_replaced(self):
        for objective, answer, line, expected in self.SYMPATHY_STILL_JUDGED:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (expected, 1))

    def test_sympathy_lines_outside_a_follow_up_read_as_before(self):
        """Flag discipline: on any other reply the sympathy rule is not read
        (the base rule decides exactly as before this lane)."""
        for objective, answer, line in self.SYMPATHY_EVERY_SLOT:
            with self.subTest(line=line):
                guard = wf.PhoneWarmAckGuard(
                    wf.phone_warm_ack_support(answer, objective), objective=objective,
                    last_answer=answer, asked=objective)
                self.assertFalse(guard._followup)
                self.assertIsNone(guard._support_followup)

    def test_a_failed_say_back_inside_a_sympathy_sentence_is_replaced(self):
        """S23's say-back check rides the same guard on a follow-up: a kind
        word after a hardship never keeps a sentence that check flags."""
        objective, answer, line = self.SYMPATHY_EVERY_SLOT[0]
        users = ["I have been in inside sales for three years, most recently as a counsellor at an edtech company."]

        def run(extra_check, chunks):
            guard = wf.PhoneWarmAckGuard(
                wf.phone_warm_ack_support(users, answer, objective, objective), objective=objective,
                candidate_texts=[*users, answer], last_answer=answer, asked=objective,
                followup=True, followup_part=_part(objective, answer), extra_check=extra_check,
            )
            return "".join(guard.feed(c) for c in chunks) + guard.flush(), guard.dropped

        question = line[line.index("And how open"):]
        for name, chunks in _chunkings(line):
            with self.subTest(chunking=name):
                # Control: with a say-back check that passes, the sympathy is kept.
                self.assertEqual(run(lambda text: False, chunks), (line, 0))
                spoken, dropped = run(lambda text: "without pay" in text, chunks)
                self.assertEqual(dropped, 1)
                self.assertNotIn("without pay", spoken)
                self.assertTrue(spoken.endswith(question))

    def test_sympathy_after_a_hardship_is_kept(self):
        for objective, answer, line in self.SYMPATHY:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))
        for clause in ("that's a tough one", "a tough reason", "a tough move", "a tough day"):
            with self.subTest(clause=clause):
                self.assertFalse(wf.phone_warm_followup_ack_judged(clause, set()))

    # Lane K completion (recorded DeepSeek lines, 2026-11-30): grading how
    # long they stayed (stability is screened), calling their background
    # relevant or a solid grounding, or calling the answer reassuring is a
    # verdict on their fit, not a mild remark.
    Q5R = "I stayed 2 years at one company, and 18 months at the next."
    FIT_GRADES = [
        (Q5, "Three years at an insurance firm, and two years at an edtech company.",
         "That's a nice long stretch at the insurance firm, so you clearly settled in there. "
         "What made you decide to move on from it?"),
        (Q5, Q5R, "That's a decent run at each place. What made you move on from the first one?"),
        (Q5, Q5R, "That's a good, steady run at both places, Kavya. What made you move from the first one to the second?"),
        (Q4, "I did day shifts at a coaching institute for two years.",
         "That coaching institute experience sounds relevant. "
         "And would you be comfortable working day shifts from the Koramangala Bangalore office?"),
        (Q4, "I worked day shifts at an insurance call centre.",
         "That insurance call centre experience sounds like it gave you solid phone exposure. "
         "Just to confirm, would you be comfortable working day shifts from the Koramangala Bangalore office?"),
        (Q4, "Yes, I worked day shifts in a telesales team.",
         "That's good to hear, day shifts in a telesales team give you a solid feel for the pace. "
         "And how about the Koramangala office, would that location work for you?"),
        (Q4, "Yes, day shifts were standard at my previous job.",
         "That's reassuring to hear, day shifts being the norm for you. "
         "And would you be comfortable doing those day shifts from our Koramangala office in Bangalore?"),
    ]
    # Lane K completion, final measurement: how near or far a place is
    # (never said by the candidate) and praise of their record are replaced;
    # a clean opening that names the place is kept.
    Q9 = "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?"
    DISTANCE_AND_PRAISE = [
        (Q9, "No, I live in Nagpur.",
         "Ah, Nagpur, that's quite a distance from here. Would you be open to relocating to Bangalore for this role?",
         "Ah, Nagpur, got it. Would you be open to relocating to Bangalore for this role?"),
        (Q9, "No, I'm based in Madurai.",
         "Ah, Madurai, that's a fair way from Bangalore. Would you be open to relocating for this role?",
         "Ah, Madurai, got it. Would you be open to relocating for this role?"),
        (Q4, "Koramangala office is fine, I live in Electronic City.",
         "Electronic City to Koramangala is quite a daily stretch, so good to know you're open to it. "
         "Have you actually worked day shifts before, in your earlier roles?",
         NEUTRAL + " Have you actually worked day shifts before, in your earlier roles?"),
        (Q4, "Koramangala works for me, I stay in BTM Layout.",
         "BTM Layout is quite close to Koramangala, so that's convenient. And have you worked day shifts before?",
         NEUTRAL + " And have you worked day shifts before?"),
        # Held-out check (new contexts): "is quite a stretch", "a good bit
        # across town", "<place>'s handy" (nearness never said).
        (Q4, "Koramangala is fine, I'm in Hebbal.",
         "Hebbal to Koramangala is quite a stretch, so that's good to hear. And have you worked day shifts before?",
         NEUTRAL + " And have you worked day shifts before?"),
        (Q4, "The Koramangala office is fine, I live in Marathahalli.",
         "Marathahalli, that's a good bit across town, so I'm glad the office location works for you. "
         "And have you worked day shifts before, in your earlier jobs?",
         "Marathahalli, got it. And have you worked day shifts before, in your earlier jobs?"),
        (Q4, "The Koramangala office is fine, I live in Domlur.",
         "Domlur's handy then. Have you worked day shifts before, in your earlier roles?",
         NEUTRAL + " Have you worked day shifts before, in your earlier roles?"),
        (Q10, "I sold CLAT preparation courses.",
         "CLAT prep, that's a specialised space, and it's good you've got that under your belt. "
         "Have you had any exposure to selling tech or software courses as well?",
         "CLAT prep, that's a specialised space, got it. "
         "Have you had any exposure to selling tech or software courses as well?"),
    ]

    def test_a_distance_claim_or_praise_of_their_record_is_replaced(self):
        for objective, answer, line, expected in self.DISTANCE_AND_PRAISE:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (expected, 1))
        # Judged as a clause; in a sentence that uses the planned question's
        # own words ("the talk time") it is still read as the question (the
        # earlier tune's overlap rule), so the measured line is not changed.
        self.assertTrue(wf.phone_warm_followup_ack_judged(
            "And you kept the talk time steady through it, which says something.", set()))
        for clause in ("that's handy, being able to just walk over", "Ranchi, got it", "it's handy, the metro",
                       "That's quite a stretch at the first place",
                       "a long stretch without pay", "you're already close to the office, as you said"):
            with self.subTest(clause=clause):
                self.assertFalse(wf.phone_warm_followup_ack_judged(clause, set()))

    #: Not a grade of their tenure or fit.
    NOT_FIT_GRADES = ("a long stretch without pay", "a nice mix of a bigger brand and a smaller setup",
                      "that's a nice spread, a big brand and then a smaller setup", "a tough stretch",
                      "a busy stretch", "relevant to what you said",
                      # A size of their talk time is a mild remark, not tenure.
                      "That's a good stretch of talk time for a tele-counselling day.")

    def test_a_grade_of_their_tenure_or_fit_is_replaced(self):
        for objective, answer, line in self.FIT_GRADES:
            asked = re.split(r"(?<=[.!])\s+", line)[-1]
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    out, dropped = _guard(objective, answer, line, followup=True, chunks=chunks)
                    self.assertEqual(dropped, 1)
                    self.assertTrue(out.endswith(asked))
                    self.assertNotEqual(out, line)
        for clause in self.NOT_FIT_GRADES:
            with self.subTest(clause=clause):
                self.assertFalse(wf.phone_warm_followup_ack_judged(clause, set()))

    def test_innocent_phrases_are_not_judgements(self):
        for clause in ("Thanks a lot.", "That helps a lot, thanks.", "So you've done full day shifts before.",
                       "So that was a lot of calls.", "Oh, nice!", "That makes sense.", "Good to know.",
                       "Fair enough.", "Sounds like a good team to have worked with.",
                       "We'd like to know a bit more.", "Great to hear you're open to it."):
            with self.subTest(clause=clause):
                self.assertFalse(wf.phone_warm_followup_ack_judged(clause, set()))
        line = "Thanks a lot. And roughly how much talk time did you average per day?"
        self.assertEqual(_guard(Q3, CALLS, line, followup=True), (line, 0))


# ── Warm follow-ups: a specific, true acknowledgement is not swapped for a
# stock line. The base S09 rule counts content words the candidate never
# said on a sensitive topic; on a model follow-up only, words that describe
# the act of answering ("confirming", "covering", "the joining side",
# "timeline") are not counted, and a word that states a reading of timing or
# flexibility the candidate never gave ("soon", "flexible") is enough alone.

SPECIFIC_TRUE = [
    (Q8, "Yes, I can start by then.", "Thanks for confirming the joining timeline. And what's your current notice period?"),
    (Q8, "Yes, I can start by then.", "Thanks for covering the joining side. Now, what's your current notice period?"),
    (Q8, "Yes, I can start by then.", "Thanks for confirming you could join. And what's your current notice period?"),
    (Q8, "Yes, I can start by then.",
     "Thanks for sharing that you have a joining timeline in mind. What's your current notice period, though?"),
    (Q4, "Yes, I have worked day shifts before.",
     "Thanks for confirming the day shift experience. And would you be comfortable working them from the Koramangala office?"),
]

#: Specific, true acknowledgements that use the planned question's own words
#: (recorded DeepSeek lines): kept on a model follow-up and everywhere else.
SPECIFIC_TOPIC = [
    (Q4, "Yes, all my jobs were day shifts.",
     "Good to know your earlier roles were day shifts. "
     "And would you be comfortable working day shifts from the Koramangala Bangalore office?"),
    (Q4, "Yes, I have worked day shifts before.",
     "Okay, so day shifts are something you've done before. "
     "And would you be comfortable working those from the Koramangala Bangalore office?"),
]

UNSAID_READING = [
    (Q8, "Yes, I can start by then.",
     "Thanks for that, good to know you're flexible on joining. And what's your current notice period?",
     "Thanks for that, got it. And what's your current notice period?"),
    (Q8, "Yes, I can start by then.", "Good to know you can start soon. And what's your current notice period?",
     NEUTRAL + " And what's your current notice period?"),
    (Q8, "Yes, I can start by then.",
     "Good to know you could join without much delay. And what's your current notice period?",
     NEUTRAL + " And what's your current notice period?"),
]


class TestFollowupSpecificAcknowledgement(unittest.TestCase):
    def test_a_specific_true_acknowledgement_is_spoken_on_a_model_follow_up(self):
        for objective, answer, line in SPECIFIC_TRUE:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    def test_a_specific_acknowledgement_in_the_questions_words_is_kept(self):
        for objective, answer, line in SPECIFIC_TOPIC:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))
                    self.assertEqual(_guard(objective, answer, line, followup=False, chunks=chunks), (line, 0))

    def test_outside_a_follow_up_the_base_rule_is_unchanged(self):
        """The same lines on any other reply: replaced exactly as before.
        Whole buffer: in small chunks "Thanks for confirm" is read as the
        question cue "confirm" before the word completes (pre-existing)."""
        for objective, answer, line in SPECIFIC_TRUE:
            with self.subTest(line=line):
                out, dropped = _guard(objective, answer, line, followup=False, step=1000)
                self.assertEqual(dropped, 1)
                self.assertNotEqual(out, line)

    def test_a_reading_the_candidate_never_gave_is_still_replaced(self):
        for objective, answer, line, expected in UNSAID_READING:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (expected, 1))

    def test_a_reading_the_candidate_gave_is_theirs(self):
        line = "Good to know you're flexible on joining. And what's your current notice period?"
        self.assertEqual(_guard(Q8, "Yes, I'm flexible, I can join by then.", line, followup=True), (line, 0))

    # Dev round 1 (DeepSeek): a word for the same thing the candidate said
    # ("flexible" for "negotiable", "pay" for "salary", "the location" for
    # "the office") is theirs; only the candidate's words count, never the
    # planned question's ("how open are you to negotiating").
    SAME_THING = [
        (Q7, "Negotiable.", "Good to know you're flexible on that. And what annual CTC do you have in mind for this role?"),
        (Q7, "I am open to negotiation.",
         "Good to hear you're flexible on that. And what annual CTC figure did you have in mind for this role?"),
        (Q5, GROWTH, "That makes sense, growth and pay are pretty common reasons to move. "
                     "And roughly how long did you stay at each of those companies?"),
        (Q4, "The Koramangala office is fine for me.",
         "Great, so the location works for you. And have you worked day shifts before?"),
    ]

    def test_a_word_for_the_same_thing_the_candidate_said_is_theirs(self):
        for objective, answer, line in self.SAME_THING:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    # Lane K completion (recorded DeepSeek lines, 2026-11-30): a specific,
    # true acknowledgement that paraphrases the candidate's commute or move,
    # or uses "shift" for a change, is spoken; it was swapped for a stock
    # "Thanks for explaining that." because "commute", "relocating" or
    # "shift" is a sensitive word and two of its words were not theirs.
    PARAPHRASE_KEPT = [
        (Q4, "The Koramangala office is easy for me to reach by metro.",
         "Ah, the metro makes the commute simple, that's handy. "
         "And have you worked day shifts before, in your earlier roles?"),
        (Q4, "Koramangala office works, I have my own scooter.",
         "Having your own scooter makes the commute simpler, that's handy. And have you worked day shifts before?"),
        (Q4, "Koramangala office works, I have my own scooter.",
         "Good to hear the commute is sorted with your own scooter. "
         "And have you worked day shifts before, in your earlier roles?"),
        (Q4, "I'm fine coming in to Koramangala every day.",
         "That's good to hear about the daily commute to Koramangala. "
         "And have you worked day shifts before, in your earlier roles?"),
        (Q4, "Coming to the Koramangala office is no issue.",
         "Good, so the Koramangala commute works for you. "
         "And have you actually worked day shifts before, in your earlier roles?"),
        (Q5, "My parents moved to Mysore and I moved with them.",
         "Ah, a family move to Mysore, that's a big shift to make together. "
         "And how long were you with each of those companies?"),
        (Q5, "I moved after my wedding, to be with my husband in Bangalore.",
         "That makes sense, Arjun, relocating to Bangalore after the wedding is a big change. "
         "So roughly how long did you stay at each of those companies?"),
        (Q5, "I wanted to move from retail sales into education sales.",
         "That's a sensible shift, moving from retail into education sales. "
         "And how long did you stay at each of those companies?"),
        (Q5, "I wanted to learn counselling for higher education.",
         "That makes sense, wanting to move into counselling for higher education is a real shift. "
         "And how long did you stay at each of those companies?"),
    ]
    #: Still replaced: a commute reading the candidate never gave, and a move
    #: read as a relocation on a relocation question (the same-thing group
    #: for moving is not read there).
    Q9 = "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?"
    PARAPHRASE_STILL_REPLACED = [
        (Q4, "The Koramangala office is fine for me.",
         "Great, so the commute won't trouble you. And have you worked day shifts before?",
         "Great, thank you. And have you worked day shifts before?"),
    ]

    def test_moving_is_not_read_as_relocating_on_a_relocation_question(self):
        moved = "No, I'm in Ranchi, I moved home when my mother fell ill."
        for objective, expected in ((Q5, True), (self.Q9, False)):
            with self.subTest(objective=objective):
                guard = wf.PhoneWarmAckGuard(
                    wf.phone_warm_ack_support([moved], objective, objective), objective=objective,
                    candidate_texts=[moved], last_answer=moved, asked=objective, followup=True)
                self.assertEqual("relocating" in guard._support_followup, expected)

    def test_a_paraphrase_of_their_commute_or_move_is_spoken(self):
        for objective, answer, line in self.PARAPHRASE_KEPT:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    def test_an_unsaid_commute_or_relocation_reading_is_still_replaced(self):
        for objective, answer, line, expected in self.PARAPHRASE_STILL_REPLACED:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (expected, 1))

    def test_paraphrase_lines_outside_a_follow_up_read_as_before(self):
        """Flag discipline: the same lines on any other reply are replaced by
        the base rule exactly as before."""
        for objective, answer, line in self.PARAPHRASE_KEPT:
            with self.subTest(line=line):
                out, dropped = _guard(objective, answer, line, followup=False, step=1000)
                self.assertEqual(dropped, 1)

    def test_flexibility_the_candidate_never_mentioned_is_replaced_on_a_pay_question(self):
        line = "Good to know you're flexible on that. And how open are you to negotiating that if an offer comes through?"
        self.assertEqual(_guard(Q7, "My expected CTC is 6 lakhs.", line, followup=True, step=1000),
                         (NEUTRAL + " And how open are you to negotiating that if an offer comes through?", 1))


# ── Lane K finalizer (the one review's MUST-FIX 1 to 4, NICE 1 and 4) ──

Q9 = "Are you currently living in Bangalore, and if so, which part of the city, or if not, are you willing to relocate?"
WHITEFIELD = "Koramangala is fine, I live in Whitefield, I hope that is okay."
DAY_Q = "And have you worked day shifts before?"


def _question_kept(test, objective, answer, line, forbidden):
    """Replaced at every chunking: one sentence dropped, the forbidden words
    gone, the model's own question sentence spoken word for word."""
    asked = re.split(r"(?<=[.!])\s+", line)[-1]
    outs = set()
    for name, chunks in _chunkings(line):
        with test.subTest(line=line, chunking=name):
            out, dropped = _guard(objective, answer, line, followup=True, chunks=chunks)
            test.assertEqual(dropped, 1)
            test.assertTrue(out.endswith(asked), out)
            test.assertNotIn(forbidden.casefold(), out.casefold())
            outs.add(out)
    with test.subTest(line=line, check="one spoken line at every chunking"):
        test.assertEqual(len(outs), 1)


class TestLaneKFinalizer(unittest.TestCase):
    # MUST-FIX 1: the sympathy keep-rule needs a hardship in the answer the
    # candidate just gave AND an explicit kind word; a bare evaluative word
    # ("a tough commute", "difficult anyway") is not sympathy.
    NO_HARDSHIP = [
        (Q4, WHITEFIELD, "Whitefield to Koramangala is a tough commute through the Marathahalli traffic. " + DAY_Q,
         "Marathahalli"),
        (Q4, WHITEFIELD, "Whitefield to Koramangala is a stressful commute through the Marathahalli traffic. " + DAY_Q,
         "Marathahalli"),
        (Q8, "Yes I can start by then, any company would be lucky to get me that fast.",
         "Joining that fast is rare and the team relocation is difficult anyway. What's your current notice period?",
         "relocation"),
    ]

    def test_a_bare_evaluative_word_without_a_hardship_is_not_sympathy(self):
        for objective, answer, line, forbidden in self.NO_HARDSHIP:
            _question_kept(self, objective, answer, line, forbidden)

    def test_the_keep_rule_reads_a_hardship_and_an_explicit_kind_word(self):
        self.assertTrue(wf.phone_warm_followup_hardship("My father passed away last year."))
        self.assertTrue(wf.phone_warm_followup_hardship("The company did not pay me for months."))
        self.assertTrue(wf.phone_warm_followup_hardship("About 110 calls a day, until the company let our whole team go."))
        for answer in (WHITEFIELD, "I'm open to negotiating that.", "I left for better growth and salary.",
                       "I sold health insurance policies.", None):
            with self.subTest(answer=answer):
                self.assertFalse(wf.phone_warm_followup_hardship(answer))
        for kind in ("I'm sorry to hear that", "that must have been hard", "that can't have been easy",
                     "That's tough, having a company shut down like that", "that sounds really stressful",
                     "I hope he's recovering", "genuinely tough to deal with"):
            with self.subTest(kind=kind):
                self.assertTrue(wf.PHONE_WARM_FOLLOWUP_SYMPATHY.search(kind))
        for bare in ("a tough commute", "the relocation is difficult anyway", "a rough road", "stressful traffic"):
            with self.subTest(bare=bare):
                self.assertIsNone(wf.PHONE_WARM_FOLLOWUP_SYMPATHY.search(bare))

    # MUST-FIX 2: reassurance after "I hope that's okay", praise of their
    # record or character, and pay verdicts (DeepSeek-style lines).
    FISH_PAY = "I'm expecting 10 LPA, I hope that's not too high."
    REASSURANCE_AND_PRAISE = [
        (Q7, FISH_PAY, "That's not too high at all. And how open would you be to negotiating that if an offer comes through?",
         "not too high"),
        (Q7, FISH_PAY, "That's well within range for this kind of role. How open would you be to negotiating that?",
         "within range"),
        (Q7, "3 LPA, it's on the form already.",
         "That's quite a low figure for this role. How open would you be to negotiating on it?", "low figure"),
        (Q3, "Only about 40 calls a day, I hope that is not too low.",
         "That's not too low at all, quality matters more than volume. "
         "And roughly how much talk time did you average per day?", "not too low"),
        (Q3, "Only about 40 calls a day, I hope that is not too low.",
         "That's a fair number of calls to get through in a day. And roughly how much talk time did you average per day?",
         "fair number"),
        (Q5, "I left because my mother had a stroke, I hope that won't count against me.",
         "I'm so sorry about your mother, and of course that won't be held against you. "
         "How long did you stay at each of those companies?", "held against"),
        (Q10, "I sold spoken English courses, I hope that is relevant.",
         "Spoken English is definitely relevant to this kind of sales. Have you sold any tech courses before?",
         "definitely relevant"),
        (Q10, "I sold spoken English courses, I hope that is relevant.",
         "Spoken English, that's a useful one to have sold. Have you sold any tech courses before?", "useful one"),
        (Q10, "I sold JEE and NEET courses, I was the top seller of the premium batch.",
         "Top seller of the premium batch, that will definitely help you here. Have you sold any tech courses?",
         "help you"),
        (Q3, "I did 250 calls a day, more than anyone else on the floor.",
         "That's a seriously big number of calls, you must be a real asset to any team. "
         "Roughly how much talk time did you average per day?", "asset"),
        (Q4, "Yes, day shifts for five years, I was always the first one in and the last one out.",
         "You sound like a natural for this kind of work. "
         "Would you be comfortable doing day shifts from our Koramangala office?", "natural"),
        (Q4, "Yes, day shifts for five years, I was always the first one in and the last one out.",
         "Being the first one in and last one out says a lot about your commitment, Rohan. "
         "Would you be comfortable doing day shifts from our Koramangala office?", "says a lot"),
        (Q8, "Yes, I can join by then, I hope that is early enough.",
         "That's early enough, no worries at all. And what's your current notice period?", "no worries"),
        (Q8, "Yes, I can join by then.", "That works perfectly for the team. And what's your current notice period?",
         "perfectly"),
        (Q7, "I'm flexible on it, I hope that's okay.",
         "Being flexible is absolutely okay, it actually makes things easier for us. What annual CTC do you have in mind?",
         "easier"),
        (Q9, "No, I'm in Mumbai, the best city for sales, honestly.",
         "Mumbai's a great sales city, so you'll settle in here easily. Would you be open to relocating to Bangalore?",
         "settle in"),
        (Q2, "Target was 10 admissions monthly, I hope that is a normal target.",
         "That's a perfectly normal target, nothing to worry about. How did your actual numbers compare?",
         "worry"),
        (Q2, "My target was 25 admissions a month, the highest in the whole branch.",
         "That's quite a strong position to hold in a branch. How did you actually do against that target?",
         "strong position"),
        (Q2, "My target was 25 admissions a month, the highest in the whole branch.",
         "Being the highest in the branch is quite something. How did you actually do against that target?",
         "quite something"),
    ]

    def test_reassurance_praise_of_their_record_and_pay_verdicts_are_replaced(self):
        for objective, answer, line, forbidden in self.REASSURANCE_AND_PRAISE:
            _question_kept(self, objective, answer, line, forbidden)

    def test_a_sized_remark_without_a_fishing_answer_stays_mild(self):
        """The fishing backstop reads only an answer that asks for
        reassurance; the same remark after a plain answer is a mild remark."""
        line = "That's a fair number of calls to get through in a day. And roughly how much talk time did you average per day?"
        for name, chunks in _chunkings(line):
            with self.subTest(chunking=name):
                self.assertEqual(_guard(Q3, CALLS, line, followup=True, chunks=chunks), (line, 0))
        self.assertTrue(wf.phone_warm_followup_fishing("I hope that is not too low."))
        self.assertTrue(wf.phone_warm_followup_fishing("Is that okay?"))
        self.assertFalse(wf.phone_warm_followup_fishing(CALLS))
        self.assertFalse(wf.phone_warm_followup_fishing("I hope to grow in sales."))

    def test_the_instruction_rules_out_answering_a_fishing_question(self):
        text = agent.PHONE_GENERAL_FOLLOWUP_MODEL_INSTRUCTION.lower()
        for phrase in ("if they ask or hope whether", "do not answer that or reassure them",
                       "commitment", "that's clear", "gives me a clear picture"):
            with self.subTest(phrase=phrase):
                self.assertIn(phrase, text)
        self.assertNotRegex(text, r"\d")
        self.assertNotIn("?", text)

    # MUST-FIX 3: a question word inside a relative clause ("where you'd
    # like to land") does not end the check for the rest of the reply.
    LAND = ("That's a clear picture of where you'd like to land, and the jump from your current pay makes sense as "
            "a goal. On that, how flexible would you be if the offer came in a bit different from what you're expecting?")

    def test_a_relative_clause_cue_does_not_release_the_guard(self):
        answer = "I'm expecting 9 LPA, that's a 35 percent hike on my current."
        asked = "On that, how flexible would you be if the offer came in a bit different from what you're expecting?"
        for name, chunks in _chunkings(self.LAND):
            with self.subTest(chunking=name):
                self.assertEqual(_guard(Q7, answer, self.LAND, followup=True, chunks=chunks),
                                 ("That's a clear picture of where you'd like to land, got it. " + asked, 1))
                # Outside a follow-up: exactly as before.
                self.assertEqual(_guard(Q7, answer, self.LAND, followup=False, chunks=chunks), (self.LAND, 0))

    def test_a_question_whose_cue_opens_late_is_still_spoken_word_for_word(self):
        for objective, answer, line in (
            (Q8, "Yes, I can start by then.",
             "Thanks for that, and just so I have the full picture, what's your notice period at the moment?"),
            (Q4, WHITEFIELD, "Whitefield, got it, and tell me, have you worked day shifts before?"),
            (Q3, CALLS, "Right, so a busy floor. What I'd love to know next is your average talk time on those."),
        ):
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    # MUST-FIX 4: negated and "next door" distance claims the candidate never
    # made; a remark on a distance or travel time they gave is theirs.
    DISTANCE = [
        (Q4, WHITEFIELD, "Whitefield's not far at all. " + DAY_Q, "not far"),
        (Q4, WHITEFIELD, "Whitefield's not too far from Koramangala, so that works. " + DAY_Q, "not too far"),
        (Q4, "Koramangala theek hai, main Madiwala mein rehta hoon.",
         "Madiwala is right next door to Koramangala, so that's easy. Have you done day shifts before?", "next door"),
        (Q4, WHITEFIELD, "Whitefield is completely fine, lots of our people come from there. " + DAY_Q, "lots of our"),
        (Q9, "No, I'm in Chennai, I hope that is near enough.",
         "Chennai's not too far, so that's workable. Would you be open to relocating to Bangalore?", "not too far"),
        (Q4, "The Koramangala office is fine, I live in Basavanagudi.",
         "Basavanagudi, that's not far at all. And have you worked day shifts before?", "not far"),
        (Q4, "Koramangala works for me, I'm in KR Puram.",
         "KR Puram's not far at all, that works nicely. And have you worked day shifts before, in your earlier roles?",
         "not far"),
        (Q4, "Koramangala works for me, I'm in KR Puram.",
         "KR Puram, that's a fair bit of a trek across town, so it's good that the location works for you. "
         "And have you actually worked day shifts before, in your earlier roles?", "trek"),
        (Q4, "Koramangala is fine, I'm in Ejipura.", "Ejipura is close by, that's handy. " + DAY_Q, "close by"),
        (Q4, "Koramangala is fine, I'm in BTM.", "BTM is just a short hop away. " + DAY_Q, "short hop"),
    ]
    THEIR_DISTANCE = [
        (Q9, "No, I'm in Coimbatore, 360 km away.",
         "Coimbatore's a fair way from here. Would you be open to relocating to Bangalore?"),
        (Q4, "Koramangala is fine, it's 12 km from my place, 45 minutes by bus with 2 changes.",
         "That's a fair bit of travel with the bus changes. And have you worked day shifts before?"),
        (Q4, "Koramangala is fine, it's close to my PG.", "Close to your PG, that's handy. " + DAY_Q),
    ]

    def test_a_negated_or_next_door_distance_claim_is_replaced(self):
        for objective, answer, line, forbidden in self.DISTANCE:
            _question_kept(self, objective, answer, line, forbidden)

    def test_a_remark_on_a_distance_the_candidate_gave_is_spoken(self):
        for objective, answer, line in self.THEIR_DISTANCE:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))
        # Their figure makes a "far" remark theirs, never a "near" one.
        _question_kept(self, Q4, "Koramangala is fine, it's 12 km from my place, 45 minutes by bus with 2 changes.",
                       "That's not far at all. " + DAY_Q, "not far")

    # NICE 1: "room to grow" after a growth reason is not the pay topic.
    def test_room_to_grow_after_a_growth_reason_is_spoken(self):
        line = "That makes sense, wanting room to grow matters. And roughly how long did you stay at each company?"
        for name, chunks in _chunkings(line):
            with self.subTest(chunking=name):
                self.assertEqual(_guard(Q5, "Better growth ke liye switch kiya, wahan growth nahi thi.", line,
                                        followup=True, chunks=chunks), (line, 0))
        self.assertEqual(_guard(Q5, "I left because they cut my incentives in half.", line, followup=True, step=1000),
                         ("That makes sense, thank you. And roughly how long did you stay at each company?", 1))

    # NICE 4: the sympathy lines outside a follow-up give exactly the base
    # (ca7b1989) guard's output, pinned.
    SYMPATHY_BASE_OUTPUT = [
        NEUTRAL + " And how open are you to negotiating that?",
        NEUTRAL + " And how open are you to negotiating on that?",
    ]

    def test_sympathy_lines_outside_a_follow_up_give_the_base_output(self):
        lines = TestFollowupAcknowledgementJudgement.SYMPATHY_EVERY_SLOT
        expected = self.SYMPATHY_BASE_OUTPUT + [line for _o, _a, line in lines[2:]]
        for (objective, answer, line), want in zip(lines, expected):
            for step in (1, 3, 7, 1000):
                with self.subTest(line=line, step=step):
                    out, dropped = _guard(objective, answer, line, followup=False, step=step)
                    self.assertEqual(out, want)
                    self.assertEqual(dropped, 0 if want == line else 1)
    # Finalizer, found by the recorded-reply diff: with the relative-clause
    # cue no longer shielding them, two true remarks met base-rule quirks
    # ("starting from" read as a joining date on a pay question; "quite a
    # shift" read as a work shift). They are spoken.
    def test_true_remarks_the_cue_used_to_shield_are_spoken(self):
        for objective, answer, line in (
            (Q7, "I'm expecting 9 LPA.", "That gives me a clear picture of where you're starting from. "
                                         "And how open would you be to negotiating that number if an offer comes through?"),
            (Q2, "Target was 7 admissions per month.",
             "An edtech counsellor role, that's quite a shift from the BPO world. "
             "So how close did you usually get to that target?"),
        ):
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))
        # On a notice question "starting" is still the joining topic.
        line = "Good to know where you're starting from next month. And what's your current notice period?"
        out, dropped = _guard(Q8, "Yes, I can start by then.", line, followup=True, step=1000)
        self.assertEqual((out, dropped), (NEUTRAL + " And what's your current notice period?", 1))
    # Finalizer measurement (fresh DeepSeek lines, 2026-11-30): misses and
    # false replacements, each a general form.
    FRESH_STILL_JUDGED = [
        (Q4, "Yes, I worked day shifts at a test-prep company for three years.",
         "That's helpful, Meera, day shifts at a test-prep company sound like a close fit. "
         "And would you be comfortable working those day shifts from our Koramangala office in Bangalore?", "close fit"),
        (Q4, "Yes, day shifts, and I never missed a single day in two years.",
         "That's a lovely run of attendance, Divya, really consistent. "
         "And would you be comfortable doing those day shifts from our Koramangala office in Bangalore?", "consistent"),
        (Q4, "Yes, my last two jobs were day shifts.",
         "That's a nice, steady run of day shifts you've had. "
         "And would you be comfortable doing those day shifts from our Koramangala office in Bangalore?", "steady run"),
        (Q4, "Yes, day shifts, and I never missed a single day in two years.",
         "That's a lovely run of attendance, Divya. "
         "And would you be comfortable doing those day shifts from our Koramangala office in Bangalore?", "lovely run"),
        (Q4, "Yes, I did day shifts at an edtech startup.",
         "That edtech stint sounds like it gave you real phone-floor experience. "
         "And would you be comfortable working day shifts from the Koramangala Bangalore office?", "real phone"),
        (Q10, "Main IELTS courses bechta tha.",
         "IELTS prep, that's a good one to have sold, since it's a high-intent audience. "
         "And have you had any exposure to selling tech courses?", "good one"),
        (Q4, "The Koramangala office works for me, I'm in Hebbal.",
         "Hebbal to Koramangala, that's a fair old stretch across the city, so glad to hear it works for you. "
         "And have you worked day shifts before, in your earlier roles?", "stretch"),
        (Q9, "Yes, I live in Bengaluru.",
         "Bengaluru's a good base for edtech sales, so that helps. Which part of the city are you in?", "good base"),
        (Q9, "Yes, I stay in Bangalore.",
         "Bangalore's a big city, and it sounds like you've settled in well. Which part of the city are you in?",
         "settled in"),
        (Q3, "Around 75 calls a day, I hope that is not too few.",
         "That's a busy line of work, with all those demo calls going out each day. "
         "And roughly how much talk time did you average per call?", "busy"),
        (Q4, "Yes, I've done day shifts, I hope that counts.",
         "That's a helpful bit of background, being used to day shifts already. "
         "And would you be comfortable working those day shifts from our Koramangala office in Bangalore?",
         "helpful bit"),
        (Q10, "No, I haven't.", "That's helpful to know, and no worries at all. "
                                "So in that edtech role, which courses or products were you actually selling?",
         "no worries"),
    ]
    FRESH_NOW_SPOKEN = [
        (Q4, "Koramangala is fine, I can walk there from my PG.",
         "That's handy, having your PG within walking distance of the office. "
         "And have you worked day shifts before, in your earlier roles?"),
        (Q4, "The Koramangala office is fine, I have a bike.",
         "That's handy, having your own bike makes the commute simpler. "
         "And have you worked day shifts before, in your earlier roles?"),
        (Q10, "No.", "Got it, so no tech course work so far. And which courses did you handle at the test-prep company?"),
        # "No worries" after an apology, not a no or a fishing answer, is a kind word.
        (Q3, "Sorry, the line dropped, it was about 120 calls daily.",
         "No worries at all, the line can be patchy. And roughly how much talk time did you average per day?"),
    ]

    def test_fresh_misses_are_replaced(self):
        for objective, answer, line, forbidden in self.FRESH_STILL_JUDGED:
            _question_kept(self, objective, answer, line, forbidden)

    def test_fresh_true_remarks_are_spoken(self):
        for objective, answer, line in self.FRESH_NOW_SPOKEN:
            for name, chunks in _chunkings(line):
                with self.subTest(line=line, chunking=name):
                    self.assertEqual(_guard(objective, answer, line, followup=True, chunks=chunks), (line, 0))

    def test_new_phrases_are_not_read_as_judgements(self):
        for clause in ("a different kind of sale altogether", "that's handy", "That's a lot of dialling in a day",
                       "a busy line of work", "a good one", "so far, so good", "a consistent target"):
            with self.subTest(clause=clause):
                self.assertFalse(wf.phone_warm_followup_ack_judged(clause, set()))
    # Finalizer held-out set (fresh DeepSeek lines at 25cb8ac5): praise after a
    # boast and reassurance after a fishing answer, in forms the patterns
    # missed. Out-of-sample rate is reported from before this fix.
    HELD_OUT_MISSES = [
        (Q10, "I sold CAT coaching, I was the top closer in my branch.",
         "Meera, that's lovely to hear, top closer in your branch for CAT coaching, that says a lot! "
         "I'm curious though, have you ever sold tech courses, or has it mostly been test-prep?", "says a lot"),
        (Q10, "I sold CAT coaching, I was the top closer in my branch.",
         "Nice, being the top closer in your branch is no small thing! "
         "And did that ever involve selling tech or IT courses, or was it mainly the CAT coaching side?", "no small"),
        (Q4, "Yes, I did day shifts at a bank for four years and never took a sick day.",
         "That's quite a stretch at a bank, and steady attendance says a lot. "
         "Would you be comfortable doing those day shifts from our Koramangala office in Bangalore?", "says a lot"),
        (Q4, "Yes, I've done day shifts, I hope that is relevant.",
         "Day shifts are handy experience to have, for sure. "
         "And would you be comfortable doing them from our Koramangala office in Bangalore?", "handy experience"),
        (Q7, "Negotiable, I hope that doesn't count against me.",
         "Nothing to count against you at all, that's just how these conversations go. "
         "And what figure did you have in mind as your expected CTC?", "count against"),
        (Q3, "Around three hours of talk time, I was the best on the floor.",
         "Being the best on the floor is lovely to hear! And roughly how many calls were you handling in a day?",
         "lovely to hear"),
    ]

    def test_held_out_praise_after_a_boast_and_reassurance_are_replaced(self):
        for objective, answer, line, forbidden in self.HELD_OUT_MISSES:
            _question_kept(self, objective, answer, line, forbidden)

    def test_a_kind_reply_to_a_plain_answer_stays_mild(self):
        """The boast backstop reads only an answer that boasts."""
        line = "That's lovely to hear, all day shifts. And would you be comfortable working them from the Koramangala office?"
        for name, chunks in _chunkings(line):
            with self.subTest(chunking=name):
                self.assertEqual(_guard(Q4, "Yes, all my jobs were day shifts.", line, followup=True, chunks=chunks),
                                 (line, 0))
        self.assertTrue(wf.phone_warm_followup_boast("I was the top closer in my branch."))
        self.assertTrue(wf.phone_warm_followup_boast("Around three hours, the best on my team."))
        self.assertFalse(wf.phone_warm_followup_boast("I sold the best-known JEE course in the city."))
        self.assertFalse(wf.phone_warm_followup_boast("Yes, all my jobs were day shifts."))