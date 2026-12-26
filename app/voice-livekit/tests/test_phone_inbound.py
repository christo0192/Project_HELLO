"""M065 PR-2: the pure inbound parts (words, reader, clock, settings, copy)."""

from __future__ import annotations

import json
import os
import re
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest import mock

import persistence
import phone
import phone_inbound as inbound
import phone_interest

IST = timezone(timedelta(hours=5, minutes=30))
CO = "Interview Kickstart"
ROLE = "Senior Data Engineer"


def ist(hour: int, minute: int = 0, second: int = 0) -> datetime:
    return datetime(2026, 12, 28, hour, minute, second, tzinfo=IST)


def opening(**kwargs) -> inbound.InboundOpening:
    base = {"dialled_before": True, "no_dial": False, "role_title": ROLE}
    return inbound.InboundOpening(**{**base, **kwargs})


class ApprovedWordsTest(unittest.TestCase):
    """Every line, byte for byte as the owner approved it."""

    def test_pick_up_and_silence(self) -> None:
        self.assertEqual(inbound.PICKUP_TEXT, "Hello? Who's this?")
        self.assertEqual(
            inbound.PICKUP_SILENCE_TEXT,
            f"Hello? This is Christy from the hiring team at {CO}. Who's this?")

    def test_name_matched(self) -> None:
        self.assertEqual(
            inbound.matched_text("Priya", opening()),
            f"Hi Priya, thanks for calling back. This is Christy from the hiring team at {CO}. "
            f"We tried reaching you about the {ROLE} role.")
        self.assertEqual(
            inbound.matched_text("Priya", opening(dialled_before=False)),
            f"Hi Priya, thanks for calling back. This is Christy from the hiring team at {CO}. "
            f"This line is about the {ROLE} role.")

    def test_name_matched_with_the_time_greeting(self) -> None:
        self.assertEqual(
            inbound.matched_text("Priya", opening(), greeting="Good evening"),
            f"Good evening, Priya. Thanks for calling back. This is Christy from the hiring team at {CO}. "
            f"We tried reaching you about the {ROLE} role.")

    def test_closed_question(self) -> None:
        self.assertEqual(
            inbound.closed_question_text("Priya", opening()),
            f"Thanks for calling back. This is Christy from the hiring team at {CO}. "
            "We tried reaching this number earlier. Am I speaking to Priya?")
        self.assertEqual(
            inbound.closed_question_text("Priya", opening(dialled_before=False)),
            f"Thanks for calling back. This is Christy from the hiring team at {CO}. "
            "Am I speaking to Priya?")
        self.assertEqual(
            inbound.closed_question_text("", opening()),
            f"Thanks for calling back. This is Christy from the hiring team at {CO}. "
            "We tried reaching this number earlier. Am I speaking to the right person?")

    def test_on_yes(self) -> None:
        self.assertEqual(inbound.confirmed_text("Priya", opening()),
                         f"Thanks, Priya. We called about the {ROLE} role.")
        self.assertEqual(inbound.confirmed_text("Priya", opening(dialled_before=False)),
                         f"Thanks, Priya. This line is about the {ROLE} role.")

    def test_no_line_is_made_up_when_a_value_is_missing(self) -> None:
        # No approved line thanks a caller with no usable name or names no role.
        self.assertIsNone(inbound.confirmed_text("", opening()))
        self.assertIsNone(inbound.confirmed_text("Priya", opening(role_title=None)))
        self.assertEqual(
            inbound.matched_text("Priya", opening(role_title=None)),
            f"Hi Priya, thanks for calling back. This is Christy from the hiring team at {CO}.")

    def test_fixed_endings(self) -> None:
        self.assertEqual(
            inbound.WRONG_PERSON_TEXT,
            "Sorry about the mix-up, we had the wrong details for this number. I'll have it corrected. "
            "Thanks for calling, and goodbye.")
        self.assertEqual(
            inbound.BUSY_TEXT,
            "No problem at all, I completely understand. Our team will reach out to arrange another time, "
            "or you can call this number back between 9 in the morning and 9 at night. Thanks so much for "
            "calling. Take care, bye.")
        self.assertEqual(
            inbound.BUSY_NO_DIAL_TEXT,
            "No problem at all, I completely understand. You can call this number back between 9 in the "
            "morning and 9 at night. Thanks so much for calling. Take care, bye.")
        self.assertEqual(
            inbound.DEFERRAL_GOODBYE_TEXT,
            "Sorry, I'll let you go for now. You can call this number back between 9 in the morning and 9 "
            "at night. Bye!")
        self.assertEqual(
            inbound.RESUME_TEXT,
            "Thanks for calling back, it's Christy again. Sorry, we got cut off earlier. Let's pick up "
            "where we left off.")
        self.assertEqual(
            inbound.AI_IDENTITY_TEXT,
            f"Yes, I'm an AI voice assistant with the hiring team at {CO}.")

    def test_reason_lines_per_bot_type(self) -> None:
        self.assertEqual(
            inbound.reason_text(phone_interest.COLD, ROLE),
            f"Thanks for calling back. We reached out about the {ROLE} role at {CO}. Your background stood "
            "out to our hiring team for this role, so I wanted to speak with you. Would you be interested "
            "in taking this further?")
        self.assertEqual(
            inbound.reason_text(phone_interest.WARM, ROLE),
            f"Thanks for calling back, and for your interest in the {ROLE} role at {CO}. I'd like to take "
            "your application forward on this call. Is this still something you'd like to explore?")
        self.assertEqual(
            inbound.reason_text(phone_interest.REACTIVATION, ROLE),
            f"Thanks for calling back. We reached out about the {ROLE} role at {CO}. We were in touch with "
            "you earlier about an opportunity with us, and this role has opened up again, so I wanted to "
            "check: would you be interested in being considered for it?")

    def test_the_two_no_dial_busy_lines_promise_no_call(self) -> None:
        for line in (inbound.BUSY_NO_DIAL_TEXT, inbound.DEFERRAL_GOODBYE_TEXT):
            self.assertNotRegex(line, r"(?i)\b(?:reach out|call you|contact you|team will)\b")


class ReaderTest(unittest.TestCase):
    def test_a_matching_name(self) -> None:
        for text in (
            "Priya.", "I'm Priya", "I am Priya.", "Priya speaking", "Priya here", "Priya this side.",
            "this is Priya", "Hi, this is Priya, I got a missed call from this number.", "It's Priya.",
            "my name is Priya Sharma", "Myself Priya", "Priya Sharma.", "Priya bol rahi hoon",
            "I got a missed call. This is Priya.",
        ):
            with self.subTest(text=text):
                self.assertEqual(inbound.read_caller_name(text, "Priya")[0], inbound.NAME_MATCH)

    def test_a_greeting_or_a_near_name_is_no_match(self) -> None:
        # "Haan, Priya" may as well be said TO Priya: the closed question costs one line.
        for text, kind in (("Hello, yes, Priya Sharma.", inbound.NAME_UNCLEAR), ("Haan ji, Priya", inbound.NAME_UNCLEAR),
                           ("Hello Priya", inbound.NAME_UNCLEAR), ("This is Riya", inbound.NAME_VARIANT),
                           ("Priyanka speaking", inbound.NAME_VARIANT)):
            with self.subTest(text=text):
                self.assertEqual(inbound.read_caller_name(text, "Priya")[0], kind)

    def test_no_name(self) -> None:
        for text in ("who is this?", "I got a missed call", "I got a missed call from this number.",
                     "hello?", "Hello, hello", "yes", "", None, "Haan ji"):
            with self.subTest(text=text):
                self.assertEqual(inbound.read_caller_name(text, "Priya")[0], inbound.NAME_NONE)

    def test_another_name(self) -> None:
        for text in ("Ravi", "This is Ravi, Priya's father.", "I'm Ravi", "Ravi speaking"):
            with self.subTest(text=text):
                self.assertEqual(inbound.read_caller_name(text, "Priya")[0], inbound.NAME_OTHER)

    def test_words_about_the_candidate_are_never_a_match(self) -> None:
        for text in ("Is this Priya?", "Is Priya here?", "This is Priya's father", "This is Priya's phone",
                     "this is not Priya", "I'm not Priya", "Priya is not here", "Can I talk to Priya",
                     "This is Priya brother", "This is Priya phone number", "Priya?"):
            with self.subTest(text=text):
                self.assertNotEqual(inbound.read_caller_name(text, "Priya")[0], inbound.NAME_MATCH)

    def test_an_unusable_record_name_never_matches(self) -> None:
        for record in ("", None, "प्रिया"):
            with self.subTest(record=record):
                self.assertNotEqual(inbound.read_caller_name("This is Priya", record)[0], inbound.NAME_MATCH)
        self.assertNotEqual(inbound.read_caller_name("प्रिया", "Priya")[0], inbound.NAME_MATCH)

    def test_when_the_judge_is_asked_for_an_exit(self) -> None:
        for text in ("Priya.", "this is Priya", "who is this?", "I got a missed call", "Ravi", "hello?"):
            with self.subTest(text=text):
                self.assertFalse(inbound.reply_needs_judge(text))
        for text in ("This is Priya and I do not want any more of these calls", "Mujhe call mat karo",
                     "This is Priya, I'm driving", "I was wondering what all this is regarding today"):
            with self.subTest(text=text):
                self.assertTrue(inbound.reply_needs_judge(text))

    def test_a_yes_with_more_in_it(self) -> None:
        # The table of replies is in test_phone_inbound_identity.py.
        for text in ("Yes, but I'm driving", "Haan ji, speaking", "Yeah call me later"):
            self.assertEqual(inbound.read_identity_reply(text, "Priya"), inbound.IDENTITY_YES, text)
        for text in ("I'm driving", "", None, "Hello?"):
            self.assertEqual(inbound.read_identity_reply(text, "Priya"), inbound.IDENTITY_UNCLEAR, text)
        for text in ("Yes", "Yes, speaking", "Haan ji, boliye"):
            self.assertTrue(inbound.is_plain_yes(text, "Priya"), text)
        for text in ("Yes, but I'm driving", "Yeah call me later", "Priya", "No"):
            self.assertFalse(inbound.is_plain_yes(text, "Priya"), text)

    def test_a_yes_with_a_question_counts_when_it_was_asked_again(self) -> None:
        for text in ("Yes, and I am very annoyed. What do you want?", "Yes, what is this about?",
                     "Yes, who is this?", "Yes speaking, who are you?", "Haan, kaun bol raha hai?"):
            with self.subTest(text=text):
                self.assertEqual(inbound.read_identity_reply(text, "Priya"), inbound.IDENTITY_UNCLEAR)
                self.assertEqual(
                    inbound.read_identity_reply(text, "Priya", asked_again=True), inbound.IDENTITY_YES)
        for text in ("Yes?", "Yes, who should I say is calling?", "Yes, do you want to speak to her?",
                     "Yes, what do you want from Priya?", "Yes, can I take a message?", "Yes, this is her brother, why?",
                     "Yes, wrong number, right?", "Who is this?", "What do you want?", "Yes, no, who is this?",
                     "Yes, this is Vikram, who is this?", "Yes, shall I give her the phone?",
                     "Yes, which Priya?", "Yes, who are you looking for?", "Haan, kaun chahiye?",
                     "Yes, are you sure you have the right number?", "Yes, but who is Priya?",
                     "Yes, do you want Priya?", "Haan ji, kisse baat karni hai?"):
            with self.subTest(text=text):
                self.assertNotEqual(
                    inbound.read_identity_reply(text, "Priya", asked_again=True), inbound.IDENTITY_YES)

    def test_with_no_name_on_record_only_a_yes_counts(self) -> None:
        for record in ("", None):
            self.assertEqual(inbound.read_identity_reply("Yes", record), inbound.IDENTITY_YES)
            self.assertEqual(inbound.read_identity_reply("This is Priya", record), inbound.IDENTITY_UNCLEAR)
            self.assertEqual(inbound.read_identity_reply("No", record), inbound.IDENTITY_NO)


class ClockTest(unittest.TestCase):
    BOUNDARIES = (
        ((4, 59, 59), None, False), ((5, 0, 0), "Good morning", False),
        ((11, 59, 58), "Good morning", False), ((12, 0, 0), "Good afternoon", False),
        ((16, 59, 59), "Good afternoon", False), ((17, 0, 0), "Good evening", False),
        ((19, 59, 59), "Good evening", False), ((20, 0, 0), "Good evening", True),
        ((20, 59, 59), "Good evening", True), ((21, 0, 0), None, False),
    )

    def _check(self) -> None:
        for at, word, late in self.BOUNDARIES:
            with self.subTest(at=at):
                now = ist(*at).astimezone(timezone.utc)
                self.assertEqual(inbound.greeting_word(now), word)
                self.assertEqual(inbound.late_apology_due(now), late)

    def test_boundaries(self) -> None:
        self._check()
        self.assertEqual(inbound.part_of_day(ist(3)), "late")
        self.assertEqual(inbound.part_of_day(ist(9)), "morning")

    def test_the_machine_time_zone_does_not_matter(self) -> None:
        for zone in ("UTC", "America/New_York"):
            with self.subTest(zone=zone), mock.patch.dict(os.environ, {"TZ": zone}):
                tzset = getattr(time, "tzset", None)
                if callable(tzset):
                    tzset()
                try:
                    self._check()
                finally:
                    if callable(tzset):
                        os.environ.pop("TZ", None)
                        tzset()

    def test_a_naive_time_raises(self) -> None:
        with self.assertRaises(ValueError):
            inbound.part_of_day(datetime(2026, 12, 28, 9))


class SettingsTest(unittest.TestCase):
    READERS = (
        ("PHONE_INBOUND_MODE", inbound.inbound_mode_enabled),
        ("PHONE_INBOUND_TIME_GREETING", inbound.inbound_time_greeting_enabled),
        ("PHONE_OUTBOUND_TIME_GREETING", inbound.outbound_time_greeting_enabled),
    )

    def test_default_is_off_and_silent(self) -> None:
        for name, reader in self.READERS:
            for raw in (None, "", "false", "off", "0", "no", " FALSE "):
                env = {} if raw is None else {name: raw}
                with self.subTest(name=name, raw=raw), mock.patch.dict(os.environ, env), \
                        mock.patch.object(inbound, "_log") as log:
                    if raw is None:
                        os.environ.pop(name, None)
                    self.assertFalse(reader())
                    log.warn.assert_not_called()

    def test_on(self) -> None:
        for name, reader in self.READERS:
            for raw in ("true", "on", "1", " True "):
                with self.subTest(name=name, raw=raw), mock.patch.dict(os.environ, {name: raw}):
                    self.assertTrue(reader())

    def test_rubbish_is_off_with_a_fixed_code_and_never_raises(self) -> None:
        for name, reader in self.READERS:
            for raw in ("yess", "tru", "+910000000000", "\U0001f600", "{}"):
                with self.subTest(name=name, raw=raw), mock.patch.dict(os.environ, {name: raw}), \
                        mock.patch.object(inbound, "_log") as log:
                    self.assertFalse(reader())
                    log.warn.assert_called_once()
                    self.assertEqual(log.warn.call_args.kwargs["error_type"], "phone_inbound_setting")
                    self.assertEqual(log.warn.call_args.kwargs["error_category"], "invalid_treated_as_off")
                    self.assertNotIn(raw, json.dumps(log.warn.call_args.kwargs, ensure_ascii=False))


class GateCopyTest(unittest.TestCase):
    def all_inbound_lines(self) -> list[str]:
        lines = [inbound.PICKUP_TEXT, inbound.PICKUP_SILENCE_TEXT, inbound.WRONG_PERSON_TEXT, inbound.BUSY_TEXT,
                 inbound.BUSY_NO_DIAL_TEXT, inbound.DEFERRAL_GOODBYE_TEXT, inbound.RESUME_TEXT,
                 inbound.AI_IDENTITY_TEXT]
        for dialled in (True, False):
            for name in ("Priya", "Anne-Marie", "D'Souza", "St. John"):
                op = opening(dialled_before=dialled)
                lines += [inbound.closed_question_text(name, op), inbound.confirmed_text(name, op)]
                lines += [inbound.matched_text(name, op, greeting=g)
                          for g in (None, "Good morning", "Good afternoon", "Good evening")]
            lines.append(inbound.closed_question_text("", opening(dialled_before=dialled)))
        lines.append(inbound.matched_text("Priya", opening(role_title=None)))
        lines += [inbound.reason_text(t, ROLE) for t in phone_interest.BOT_TYPES]
        lines += [phone_interest.identity_text_with_reason("Priya", ROLE, greeting=g)
                  for g in (inbound.Greeting("Good morning"), inbound.Greeting("Good evening", late=True))]
        return lines

    def test_every_inbound_line_is_gate_copy(self) -> None:
        for line in self.all_inbound_lines():
            with self.subTest(line=line):
                self.assertTrue(phone.is_gate_copy(line))

    def test_the_patterns_are_anchored_at_both_ends(self) -> None:
        for line in self.all_inbound_lines():
            for changed in (line + " And what is your notice period?", "So. " + line):
                with self.subTest(line=changed):
                    self.assertFalse(phone.is_gate_copy(changed))

    def test_real_screening_turns_keep_their_answer(self) -> None:
        for text in ("Thanks, Priya. How many years have you worked with Python?",
                     "Thanks for sharing. We called about the notice period.",
                     "Hi Priya, thanks for calling back. What is your notice period?",
                     "Good evening, Priya. Tell me about your current role.",
                     "Are you still in the Data Engineer role?"):
            with self.subTest(text=text):
                self.assertFalse(phone.is_gate_copy(text))
        fixture = json.loads((Path(__file__).parent / "fixtures" / "gate_bank_synthetic.json")
                             .read_text(encoding="utf-8"))
        strings: list[str] = []

        def walk(value) -> None:
            if isinstance(value, str):
                strings.append(value)
            elif isinstance(value, dict):
                for item in value.values():
                    walk(item)
            elif isinstance(value, list):
                for item in value:
                    walk(item)
        walk(fixture)
        self.assertGreater(len(strings), 20)
        for text in strings:
            self.assertFalse(inbound.is_inbound_copy(text), text)


class ContextFieldsTest(unittest.TestCase):
    BASE = {"session_id": "s", "candidate_id": "c", "room_name": "phone-x", "status": "active"}

    def test_absent_is_outbound(self) -> None:
        ctx = persistence.parse_worker_context(self.BASE)
        self.assertIsNone(ctx.call_direction)
        self.assertFalse(ctx.inbound_dialled_before)
        self.assertFalse(ctx.inbound_no_dial)
        self.assertFalse(inbound.is_inbound_context(ctx))

    def test_present(self) -> None:
        ctx = persistence.parse_worker_context(
            {**self.BASE, "call_direction": "inbound", "inbound_dialled_before": True, "inbound_no_dial": True})
        self.assertEqual(ctx.call_direction, "inbound")
        self.assertTrue(ctx.inbound_dialled_before and ctx.inbound_no_dial)
        self.assertTrue(inbound.is_inbound_context(ctx))

    def test_anything_else_is_outbound(self) -> None:
        for bad in ("outbound", "INBOUND", 1, True, None, {}, "+910000000000"):
            with self.subTest(bad=bad):
                ctx = persistence.parse_worker_context(
                    {**self.BASE, "call_direction": bad, "inbound_dialled_before": "true", "inbound_no_dial": 1})
                self.assertIsNone(ctx.call_direction)
                self.assertFalse(ctx.inbound_dialled_before)
                self.assertFalse(ctx.inbound_no_dial)


class HeaderTest(unittest.TestCase):
    ATTEMPT = "11111111-2222-4333-8444-555555555555"

    class P:
        def __init__(self, attributes) -> None:
            self.attributes = attributes

    def test_verdicts(self) -> None:
        same = self.ATTEMPT.replace("-", "")
        for attributes, want in (
            ({"hiku_attempt": same}, "match"), ({"hiku_attempt": same.upper()}, "match"),
            ({"hiku_attempt": "f" * 32}, "mismatch"), ({"hiku_attempt": "rubbish"}, "mismatch"),
            ({}, "absent"), ({"hiku_attempt": ""}, "absent"), (None, "absent"),
            ({"sip.phoneNumber": "+910000000000"}, "absent"),
        ):
            with self.subTest(attributes=attributes):
                self.assertEqual(inbound.attempt_header_verdict(self.P(attributes), self.ATTEMPT), want)


if __name__ == "__main__":
    unittest.main()
