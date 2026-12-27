"""With the judge away, "okay, but why do you record this?" is no consent.

A consent to the recording needs a plain agreement. The real consent reader
runs here; an acting judge is a stub that says what it heard.
"""

from __future__ import annotations

import asyncio
import types
import unittest
from unittest import mock

from tests import gate_replay as _gr  # noqa: F401 — installs the SDK stub first

import agent as agent_mod  # noqa: E402
import gate_judge  # noqa: E402
import phone  # noqa: E402

A_QUESTION = (
    "Okay, but what do you do with the recording?", "Okay but why is this being recorded", "Okay, but who will listen to it?",
    "Okay but I don't know you.", "Fine, but how long is it stored?", "Alright, but is that really needed?",
    "Okay, who are you?", "Ok, what is this company?", "Okay. Who gave you my number?", "Okay, why do you need that?",
    "Okay okay, which job is it?", "Okay, may I know who is calling?", "Okay, do I have to agree?", "Okay, is it mandatory?",
    "Yes, but why do you record this?", "Haan, aap kaun hain?", "Haan ji, kahan se bol rahe hain?", "Haan kya?",
    "Haan boliye, kaun bol raha hai?", "Haan, lekin recording kyun kar rahe ho?", "Theek hai, lekin kyun?",
    "Haan theek hai, kitna time lagega?", "Okay that's fine, what is the salary?", "It's okay. Where is the office?",
    # A word about the recording, or a question further on.
    "That's fine, but the recording bothers me. How long is it?", "Okay but can you leave out the recording?",
    "Fine. Recording is not something I like.", "Haan, recording mat karo.",
    "It's fine. I'd like to know more first. Where are you calling from?", "Okay, recording.", "Haan, par record mat kijiye.",
    "Haan bolna zaroori hai kya?", "Haan kehna padega kya?", "Haan ji bolna hai kya abhi?",
)
A_YES = (
    "Okay.", "Okay?", "Okay, go ahead.", "Okay sure.", "Okay, yes.", "Haan ji.", "Haan boliye.", "Haan ji, boliye.", "Haan bilkul.",
    "Haan, theek hai.", "Haan, koi baat nahi.", "Haan bol raha hoon.", "Theek hai.", "Ok ok, you can continue.",
    "Okay, can we start?", "Okay, what's the first question?", "Okay but please make it quick.",
    # They agree, and then ask.
    "Yes, which company is this?", "Absolutely okay. But the thing is, which company are you from?",
    "Yes sure, how long will it take?", "Yes, that's fine. Is it a work from home job?",
    # The recording, and nothing against it.
    "Okay, recording is fine.", "Okay, you can record it.", "Yes, I don't mind being recorded.", "Okay, no problem with the recording.",
    "Okay, I am okay with the recording.", "Okay, do it.", "That's fine.", "It's okay, go ahead.",
)


def _read(*replies, judge=None):
    async def run():
        turns: asyncio.Queue = asyncio.Queue()
        for reply in replies:
            turns.put_nowait(reply)
        spoken: list[str] = []

        async def say(text):
            spoken.append(text)

        return await agent_mod._classify_phone_answer(
            turns, say, answer_timeout_sec=0.05, judge=judge), spoken

    return asyncio.run(run())


def _judge(source, intent=None):
    async def decide(_phase, _line, *, legacy, wait_for_more):
        if source == gate_judge.SOURCE_LEGACY_FALLBACK:
            legacy()
        return types.SimpleNamespace(source=source, intent=intent, question=None, evidence_idx=None)

    return types.SimpleNamespace(
        acting=True, shadowing=False, decide=decide, window=lambda: [], recording_anchor_ms=lambda: None)


class TestOkayWithAQuestion(unittest.TestCase):
    def test_the_question_is_answered_and_the_notice_said_again(self):
        self.assertIn("This call is recorded", phone.PHONE_CONSENT_REASK_QUESTION_TEXT)
        for text in A_QUESTION:
            with self.subTest(text):
                decision, spoken = _read(text, "Yes, go ahead.")
                self.assertEqual(spoken, [phone.PHONE_CONSENT_REASK_QUESTION_TEXT])
                self.assertEqual(decision, phone.CLASSIFY_HUMAN)

    def test_asked_twice_it_never_becomes_a_consent(self):
        for first, second in (("Okay, who are you?", "Okay, what is this company?"),
                              ("Haan, aap kaun hain?", "Haan bolna zaroori hai kya?")):
            with self.subTest(first):
                self.assertEqual(_read(first, second)[0], phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)

    def test_no_recording_please_stays_a_refusal(self):
        self.assertEqual(_read("Okay, no recording please.")[0], phone.CLASSIFY_REFUSED)

    def test_a_plain_yes_stays_one(self):
        for text in A_YES:
            with self.subTest(text):
                self.assertEqual(_read(text), (phone.CLASSIFY_HUMAN, []))

    def test_a_judge_that_fails_leaves_the_same_rule(self):
        for text, wanted in ((A_QUESTION[0], []), (A_QUESTION[-3], []), ("Okay.", None), ("Haan ji.", None)):
            with self.subTest(text), mock.patch.object(agent_mod, "_turn_started_after", return_value=True):
                decision, spoken = _read(text, judge=_judge(gate_judge.SOURCE_LEGACY_FALLBACK))
                self.assertEqual(decision == phone.CLASSIFY_HUMAN, wanted is None)
                self.assertEqual(bool(spoken), wanted is not None)

    def test_with_the_judge_up_nothing_changes(self):
        for text in A_QUESTION:
            with self.subTest(text), \
                    mock.patch.object(agent_mod, "_judged_reply_text", side_effect=lambda _j, _i, joined: joined), \
                    mock.patch.object(phone, "okay_with_a_question", side_effect=AssertionError("asked beside the judge")):
                decision, _ = _read(text, judge=_judge("judge", gate_judge.INTENT_CONSENT_GRANTED))
                self.assertEqual(decision, phone.CLASSIFY_HUMAN)


if __name__ == "__main__":
    unittest.main()
