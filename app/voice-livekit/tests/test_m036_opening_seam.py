"""M036 S16: the opening seam (PHONE_OPENING_SEAM). Synthetic text only.

The composed role line loses hand-over fiction when the model's draft is
READ (before it is spoken or rendered), and the first question loses its
leading start-announcement before its audio prefetch renders. The exact role
and the exact key are kept. Master OFF, child OFF, malformed or unset: the
baseline bytes and behaviour, including the baseline's known defect.
No providers: every model call is a scripted fake.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

import phone

ROLE = "Customer Success Associate"
ON = {"PHONE_M036_BUNDLE": "on", "PHONE_OPENING_SEAM": "on"}
OFF = {"PHONE_M036_BUNDLE": "off", "PHONE_OPENING_SEAM": "off"}
MASTER_OFF = {"PHONE_M036_BUNDLE": "off", "PHONE_OPENING_SEAM": "on"}
CHILD_OFF = {"PHONE_M036_BUNDLE": "on", "PHONE_OPENING_SEAM": "off"}
BASELINE_PROFILES = (OFF, MASTER_OFF, CHILD_OFF, {})

HANDOVER_DRAFTS = (
    (f"Perfect, this chat is all about the {ROLE} role at Interview Kickstart, "
     "so I'll hand things over for the questions now.",
     f"Perfect, this chat is all about the {ROLE} role at Interview Kickstart."),
    (f"Just to confirm, this chat is about the {ROLE} role at Interview "
     "Kickstart, and I'll hand things over now so we can get into the questions.",
     f"Just to confirm, this chat is about the {ROLE} role at Interview Kickstart."),
    (f"Great, this chat is all about the {ROLE} role at Interview Kickstart. "
     "I'll hand things over now so we can dive into the questions.",
     f"Great, this chat is all about the {ROLE} role at Interview Kickstart."),
    (f"This chat is about the {ROLE} role at Interview Kickstart, so let me "
     "pass you over to the questions.",
     f"This chat is about the {ROLE} role at Interview Kickstart."),
)
NATURAL_DRAFT = (
    f"Lovely, this chat is about the {ROLE} role at Interview Kickstart, so "
    "let's get right into it."
)
LEADIN_QUESTIONS = (
    ("Let's jump right in — could you tell me a bit about yourself and your "
     "most recent role?",
     "Could you tell me a bit about yourself and your most recent role?"),
    ("To get us started, could you walk me through your most recent role?",
     "Could you walk me through your most recent role?"),
    ("To start, what does a typical day in your current job look like?",
     "What does a typical day in your current job look like?"),
    ("Let's go ahead and get started — what made you apply for this role?",
     "What made you apply for this role?"),
    ("Alright, let's dive in. Let's jump right in — how many years have you "
     "worked in customer support?",
     "How many years have you worked in customer support?"),
    # A filler word closed by "!" or "." before the lead-in (review nit).
    ("Okay! Let's get started. What are you doing currently?",
     "What are you doing currently?"),
    ("Great. To start, what does your current role involve?",
     "What does your current role involve?"),
)


def _fake_infer(reply):
    seen = []

    async def infer(instruction):
        seen.append(instruction)
        return reply
    return infer, seen


def _run(coro):
    return asyncio.run(coro)


class TestFlags(unittest.TestCase):
    def test_both_literal_flags_must_be_trimmed_on(self):
        for master in (None, "", "off", "false", "invalid", "ON", " on "):
            for child in (None, "", "off", "false", "1", "ON", " on "):
                with self.subTest(master=master, child=child), \
                        patch.dict(os.environ, {}, clear=True):
                    if master is not None:
                        os.environ["PHONE_M036_BUNDLE"] = master
                    if child is not None:
                        os.environ["PHONE_OPENING_SEAM"] = child
                    self.assertEqual(
                        phone.phone_opening_seam_enabled(),
                        master in ("ON", " on ") and child in ("ON", " on "))

    def test_voice_only_dark_wiring(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        flag = "PHONE_OPENING_SEAM"
        schema = json.loads((root / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][flag],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(flag, schema["components"]["api"]["variables"])
        self.assertIn(flag + "=off", (worker / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(flag + ' = "off"', (worker / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(flag, (worker / "fly.toml").read_text(encoding="utf-8"))
        # Literal reads only (the env-contract scanner sees nothing else).
        source = (worker / "phone.py").read_text(encoding="utf-8")
        self.assertIn('os.getenv("PHONE_OPENING_SEAM")', source)


class TestRoleLineReadTime(unittest.TestCase):
    def test_handover_clause_removed_exact_role_kept(self):
        for draft, expected in HANDOVER_DRAFTS:
            with self.subTest(draft=draft):
                out = phone.phone_opening_seam_role_line(draft, ROLE)
                self.assertEqual(out, expected)
                self.assertTrue(phone.phone_role_opening_clean(out, ROLE))
                self.assertNotRegex(out.lower(), r"hand|pass you|transfer")

    def test_a_natural_line_is_left_alone(self):
        self.assertEqual(phone.phone_opening_seam_role_line(NATURAL_DRAFT, ROLE), NATURAL_DRAFT)

    def test_a_line_ending_in_a_question_mark_is_unchanged(self):
        # Review nit: "sound good?" must not become "sound good?." for TTS.
        draft = f"This chat is about the {ROLE} role at Interview Kickstart, sound good?"
        self.assertTrue(phone.phone_role_opening_clean(draft, ROLE))
        self.assertEqual(phone.phone_opening_seam_role_line(draft, ROLE), draft)

    def test_transfer_fiction_that_cannot_be_cut_falls_back(self):
        for draft in (
            f"My colleague will take it from here on the {ROLE} role at Interview Kickstart.",
            f"I'll hand you over, since this is about the {ROLE} role at Interview Kickstart.",
            f"Someone else will continue the {ROLE} role chat at Interview Kickstart.",
        ):
            with self.subTest(draft=draft):
                self.assertIsNone(phone.phone_opening_seam_role_line(draft, ROLE))

    def test_stripping_never_loses_the_role_or_admits_a_question(self):
        # The role named only in the cut clause, or a question left behind:
        # rejected, so the fixed line (exact role) is spoken.
        self.assertIsNone(phone.phone_opening_seam_role_line(
            "Great to have you, and I'll hand things over for the "
            f"{ROLE} role questions now.", ROLE))
        self.assertIsNone(phone.phone_opening_seam_role_line(
            f"This is about the {ROLE} role at Interview Kickstart. Ready?", ROLE))
        self.assertIsNone(phone.phone_opening_seam_role_line(None, ROLE))

    def test_compose_on_versus_baseline(self):
        draft, expected = HANDOVER_DRAFTS[0]
        instructions = {}
        for name, profile in (("on", ON),) + tuple(
                (f"base{i}", p) for i, p in enumerate(BASELINE_PROFILES)):
            infer, seen = _fake_infer(draft)
            with self.subTest(profile=name), patch.dict(os.environ, profile, clear=True):
                out = _run(phone.phone_compose_role_opening(ROLE, infer=infer))
                instructions[name] = seen[0]
                if profile is ON:
                    self.assertEqual(out, expected)
                else:
                    # Baseline keeps its known defect: the hand-over is spoken.
                    self.assertEqual(out, draft)
        # The instruction the model receives is byte-identical ON and OFF.
        self.assertEqual(len(set(instructions.values())), 1)

    def test_compose_on_rejects_to_fixed_line_on_uncuttable_fiction(self):
        infer, _ = _fake_infer(
            f"My colleague will take it from here for the {ROLE} role at Interview Kickstart.")
        with patch.dict(os.environ, ON, clear=True):
            self.assertIsNone(_run(phone.phone_compose_role_opening(ROLE, infer=infer)))
        with patch.dict(os.environ, OFF, clear=True):
            self.assertIsNotNone(_run(phone.phone_compose_role_opening(ROLE, infer=infer)))

    def test_compose_failure_paths_unchanged_on(self):
        async def boom(_instruction):
            raise RuntimeError("provider down")
        with patch.dict(os.environ, ON, clear=True):
            self.assertIsNone(_run(phone.phone_compose_role_opening(ROLE, infer=boom)))
            self.assertIsNone(_run(phone.phone_compose_role_opening("", infer=boom)))
            infer, _ = _fake_infer(f"Hi there! This is about the {ROLE} role at Interview Kickstart.")
            # A greeting draft is still rejected (no third greeting).
            self.assertIsNone(_run(phone.phone_compose_role_opening(ROLE, infer=infer)))


class TestQ1LeadIns(unittest.TestCase):
    def test_leadins_removed_question_kept(self):
        for raw, expected in LEADIN_QUESTIONS:
            with self.subTest(raw=raw):
                out = phone.phone_strip_question_leadins(raw)
                self.assertEqual(out, expected)
                self.assertEqual(phone.phone_generated_question_act_count(out), 1)

    def test_no_leadin_or_question_words_untouched(self):
        for text in (
            "Could you walk me through your most recent role?",
            "Let's start with your background: what do you do today?",
            "To what extent have you used a CRM in your current job?",
            "First, could you tell me about yourself?",
        ):
            with self.subTest(text=text):
                self.assertEqual(phone.phone_strip_question_leadins(text), text)

    def test_strip_that_would_leave_no_question_gives_input_back(self):
        for text in ("Let's jump right in.", "To start, okay.", "First up!"):
            with self.subTest(text=text):
                # Nothing speakable is left after the cut: the input stays.
                self.assertEqual(phone.phone_strip_question_leadins(text), text)
        self.assertEqual(
            phone.phone_strip_question_leadins("Let's jump right in — tell me about yourself."),
            "Tell me about yourself.")

    def test_rephrase_on_versus_baseline_and_same_instruction(self):
        raw, expected = LEADIN_QUESTIONS[0]
        planned = "Tell me about yourself and your most recent role."
        instructions = []
        for profile in (ON,) + BASELINE_PROFILES:
            infer, seen = _fake_infer(raw)
            with self.subTest(profile=profile), patch.dict(os.environ, profile, clear=True):
                out = _run(phone.phone_rephrase_first_question(planned, infer=infer))
                instructions.append(seen[0])
                self.assertEqual(out, expected if profile is ON else raw)
        self.assertEqual(len(set(instructions)), 1)

    def test_rephrase_miss_still_verbatim_on(self):
        planned = "What is your notice period?"

        async def slow(_instruction):
            raise asyncio.TimeoutError
        with patch.dict(os.environ, ON, clear=True):
            self.assertEqual(_run(phone.phone_rephrase_first_question(planned, infer=slow)), planned)
            infer, _ = _fake_infer("Two questions? Really? Okay?")
            self.assertEqual(_run(phone.phone_rephrase_first_question(planned, infer=infer)), planned)


class TestPrefetchConsistency(unittest.TestCase):
    """The text rendered is exactly the text spoken, and the key is kept."""

    def _prefetch(self, profile):
        raw, expected = LEADIN_QUESTIONS[1]
        state = phone.PhoneAssessmentState.parse({
            "ok": True, "status": "ok",
            "context": {"session_id": "s", "candidate_name": "A", "status": "in_progress"},
            "plan": {"source": "role_template", "question_count": 2, "questions": [
                {"key": "k1", "text": "Walk me through your most recent role.",
                 "mandatory": True, "hint": None},
                {"key": "k2", "text": "What is your notice period?",
                 "mandatory": True, "hint": None},
            ]},
            "progress": {"cursor": 0, "next_key": "k1", "completed_keys": [],
                         "plan_complete": False},
            "turns": [], "assessment_exists": False,
        })
        rendered = []

        async def render(text):
            rendered.append(text)
            return [f"frame:{text}"]

        async def scenario():
            async def infer(_instruction):
                return raw
            with patch.object(phone, "_default_phone_interviewer_text", infer):
                prefetch = phone.phone_start_q1_prefetch(state, render=render)
                await asyncio.sleep(0.05)
                taken = await phone.phone_take_q1_prefetch(
                    prefetch, cursor=0, question=state.question_at(0), wait_sec=1.0)
            return prefetch, taken
        with patch.dict(os.environ, profile, clear=True):
            prefetch, taken = _run(scenario())
        return prefetch, taken, rendered, raw, expected

    def test_on_renders_the_cleaned_text_for_the_same_key(self):
        prefetch, taken, rendered, _raw, expected = self._prefetch(ON)
        text, frames, outcome = taken
        self.assertEqual(outcome, phone.Q1_PREFETCH_PRERENDERED)
        self.assertEqual(text, expected)
        self.assertEqual(rendered, [expected])
        self.assertEqual(frames, [f"frame:{expected}"])
        self.assertEqual((prefetch.cursor, prefetch.key), (0, "k1"))

    def test_baseline_renders_the_raw_text(self):
        for profile in BASELINE_PROFILES:
            with self.subTest(profile=profile):
                prefetch, taken, rendered, raw, _expected = self._prefetch(profile)
                self.assertEqual(taken[0], raw)
                self.assertEqual(rendered, [raw])
                self.assertEqual(prefetch.key, "k1")


class TestLegalAndFixedCopyUntouched(unittest.TestCase):
    def test_fixed_role_line_and_disclosure_bytes_identical(self):
        for profile in (ON, OFF):
            with self.subTest(profile=profile), patch.dict(os.environ, profile, clear=True):
                self.assertEqual(
                    phone.phone_role_opening_text(ROLE),
                    f"Before we dive in, just to confirm — this is about the {ROLE} "
                    "role at Interview Kickstart.")
                self.assertTrue(phone.is_gate_copy(phone.PHONE_DISCLOSURE_TEXT))

    def test_role_opening_instruction_identical_on_and_off(self):
        captured = {}
        for name, profile in (("on", ON), ("off", OFF), ("unset", {})):
            with patch.dict(os.environ, profile, clear=True):
                captured[name] = phone.phone_role_opening_instruction(ROLE)
        self.assertIsNotNone(captured["on"])
        self.assertEqual(captured["on"], captured["off"])
        self.assertEqual(captured["on"], captured["unset"])


if __name__ == "__main__":
    unittest.main()
