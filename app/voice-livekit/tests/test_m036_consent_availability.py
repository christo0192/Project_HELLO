"""Addendum 1 (owner + Legal, 2026-12-08): the availability consent line (W2)
and no "you applied" on a cold call (W3).

The consent reader is the REAL `agent._classify_phone_answer` (legacy reading,
no judge); the gate is the REAL `phone.run_phone_gate` (conversational flow).
Synthetic text only.
"""

from __future__ import annotations

import asyncio
import os
import types
import unittest
from unittest import mock

from tests import gate_replay as _gr  # noqa: F401 — installs the SDK stub first
from tests.test_phone_conversational_gate import NAME, _GateHarness, _RecordingClient

import agent as agent_mod  # noqa: E402
import phone  # noqa: E402

ON = {"PHONE_M036_BUNDLE": "on", "PHONE_CONSENT_AVAILABILITY": "on", "PHONE_GATE_FLOW": "conversational"}
LINE = ("This call is recorded so the hiring team can review it. Are you available right now? "
        "Is it okay to continue?")
CLARIFY = "No problem. Is it that now isn't a good time, or would you rather not be recorded?"


class Copy(unittest.TestCase):
    def test_the_legal_approved_bytes(self):
        self.assertEqual(phone.PHONE_CONSENT_AVAILABILITY_TEXT, LINE)
        self.assertEqual(phone.PHONE_CONSENT_AVAILABILITY_CLARIFY_TEXT, CLARIFY)
        self.assertTrue(LINE.startswith(phone.PHONE_DISCLOSURE_RECORDING_SENTENCE + " "))
        self.assertEqual(phone.PHONE_CONSENT_NOTICE_VERSION_AVAILABILITY, "phone_consent_v2_availability")
        for text in (LINE, CLARIFY):
            self.assertTrue(phone.is_gate_copy(text), text)
        self.assertTrue(phone.phone_disclosure_line_start(LINE))

    def test_unchanged_legal_strings(self):
        self.assertEqual(phone.PHONE_DISCLOSURE_RECORDING_SENTENCE,
                         "This call is recorded so the hiring team can review it.")
        self.assertEqual(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT,
                         "Quick note before we start. This call is recorded so the hiring team can review it. "
                         "Is it okay to continue?")
        self.assertEqual(phone.PHONE_CONSENT_REASK_UNCLEAR_TEXT,
                         "Sorry, I didn't quite catch that. Is it okay if we carry on with this recorded call?")
        self.assertEqual(phone.PHONE_CONSENT_REASK_AFTER_ANSWER_TEXT,
                         "This call is recorded so the hiring team can review it. Is it okay if we carry on?")

    def test_switch(self):
        with mock.patch.dict(os.environ, ON):
            self.assertTrue(phone.phone_consent_availability_enabled())
        with mock.patch.dict(os.environ, {**ON, "PHONE_CONSENT_AVAILABILITY": "off"}):
            self.assertFalse(phone.phone_consent_availability_enabled())
        with mock.patch.dict(os.environ, {**ON, "PHONE_M036_BUNDLE": "off"}):
            self.assertFalse(phone.phone_consent_availability_enabled())


def _read(replies, *, line=LINE, env=ON, role_title=None, cold=False, patch_legacy=None):
    """Run the real consent reader on ``replies``; returns (decision, spoken)."""
    async def run():
        turns: asyncio.Queue = asyncio.Queue()
        for reply in replies:
            turns.put_nowait(reply)
        last = [line]
        spoken: list[str] = []

        async def say(text):
            spoken.append(text)
            last[0] = text

        decision = await agent_mod._classify_phone_answer(  # noqa: SLF001
            turns, say, answer_timeout_sec=0.05, bot_line=lambda: last[0],
            role_title=role_title, cold_call=cold)
        return decision, spoken

    with mock.patch.dict(os.environ, env):
        if patch_legacy is not None:
            with mock.patch.object(agent_mod, "classify_answer_text", patch_legacy):
                return asyncio.run(run())
        return asyncio.run(run())


class Reading(unittest.TestCase):
    def test_a_clear_yes_grants(self):
        for reply in ("Yes.", "Haan.", "Yes, I'm free."):
            with self.subTest(reply=reply):
                self.assertEqual(_read([reply])[0], phone.CLASSIFY_HUMAN)

    def test_busy_no_is_a_callback_never_a_refusal(self):
        for reply in ("No, I'm driving.", "No, I'm busy right now.", "abhi nahi, baad mein call karo"):
            with self.subTest(reply=reply):
                decision, spoken = _read([reply])
                self.assertEqual(decision, phone.CLASSIFY_CALLBACK_REQUESTED)
                self.assertNotIn(CLARIFY, spoken)

    def test_a_refusal_reading_of_a_busy_reply_becomes_the_callback(self):
        # Whatever reads "no, I'm busy" as a refusal (a judge, the legacy regex),
        # on the availability line it is not available, never a refusal.
        refused = lambda *_a, **_k: phone.CLASSIFY_REFUSED  # noqa: E731
        decision, _ = _read(["No, I'm busy right now."], patch_legacy=refused)
        self.assertEqual(decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        decision, _ = _read(["No, don't record me."], patch_legacy=refused)
        self.assertEqual(decision, phone.CLASSIFY_REFUSED)

    def test_dont_record_me_is_the_refusal_as_today(self):
        self.assertEqual(_read(["Don't record me."])[0], phone.CLASSIFY_REFUSED)

    def test_bare_no_gets_one_clarifier_then_each_ending(self):
        cases = [
            ("Bad time, call me later.", phone.CLASSIFY_CALLBACK_REQUESTED),
            ("I don't want to be recorded.", phone.CLASSIFY_REFUSED),
            ("Yes, carry on.", phone.CLASSIFY_HUMAN),
        ]
        for second, want in cases:
            with self.subTest(second=second):
                decision, spoken = _read(["No.", second])
                self.assertEqual(spoken[0], CLARIFY)
                self.assertEqual(decision, want)
                self.assertEqual(spoken.count(CLARIFY), 1)

    def test_bare_no_twice_is_unclear_then_todays_reask_decides(self):
        # Today's rule for an unclear reply: one re-ask (the unclear wording),
        # and that answer is read exactly as today (a bare no to it: refusal).
        decision, spoken = _read(["No.", "Nahi.", "Yes."])
        self.assertEqual(spoken, [CLARIFY, phone.PHONE_CONSENT_REASK_UNCLEAR_TEXT])
        self.assertEqual(decision, phone.CLASSIFY_HUMAN)
        decision, spoken = _read(["No.", "No.", "No."])
        self.assertEqual(spoken, [CLARIFY, phone.PHONE_CONSENT_REASK_UNCLEAR_TEXT])
        self.assertEqual(decision, phone.CLASSIFY_REFUSED)
        # Nothing after the re-ask: a person spoke, so the deferral (never a grant or refusal).
        decision, _ = _read(["No.", "No."])
        self.assertEqual(decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)

    def test_silence_and_unclear_as_today(self):
        decision, spoken = _read([])
        self.assertEqual(spoken, [phone.PHONE_CONSENT_REASK_SILENCE_TEXT])
        self.assertEqual(decision, phone.CLASSIFY_MACHINE)
        decision, spoken = _read(["Hmm.", "Yes."])
        self.assertEqual(spoken, [phone.PHONE_CONSENT_REASK_UNCLEAR_TEXT])
        self.assertEqual(decision, phone.CLASSIFY_HUMAN)

    def test_off_a_bare_no_is_todays_refusal(self):
        off = {**ON, "PHONE_CONSENT_AVAILABILITY": "off"}
        decision, spoken = _read(["No."], env=off, line=phone.PHONE_DISCLOSURE_CONTINUATION_TEXT)
        self.assertEqual((decision, spoken), (phone.CLASSIFY_REFUSED, []))
        # On, but the old line was spoken (e.g. the legacy flow): today's reading too.
        decision, spoken = _read(["No."], line=phone.PHONE_DISCLOSURE_CONTINUATION_TEXT)
        self.assertEqual((decision, spoken), (phone.CLASSIFY_REFUSED, []))


class ColdCallCopyW3(unittest.TestCase):
    ROLE = "Sales Program Advisor US"

    def test_cold_lines(self):
        self.assertEqual(
            phone.phone_consent_reask_text(phone.CONSENT_REASK_QUESTION, cold_role=self.ROLE),
            "Sure. It's a short screening call about the Sales Program Advisor US role at Interview Kickstart. "
            "This call is recorded so the hiring team can review it. Is it okay if we carry on?")
        self.assertEqual(phone.phone_consent_faq_text(phone.CONSENT_FAQ_WHAT_ROLE, role_title=self.ROLE, cold=True),
                         "It's about the Sales Program Advisor US role at Interview Kickstart.")
        self.assertEqual(phone.phone_consent_faq_text(phone.CONSENT_FAQ_WHAT_ROLE, role_title=None, cold=True),
                         "It's about a role at Interview Kickstart.")
        for line in (phone.phone_consent_reask_text(phone.CONSENT_REASK_QUESTION, cold_role=self.ROLE),
                     phone.phone_consent_faq_text(phone.CONSENT_FAQ_WHAT_ROLE, role_title=self.ROLE, cold=True),
                     phone.PHONE_CONSENT_FAQ_COLD_ROLE_UNKNOWN_TEXT):
            self.assertNotIn("appl", line)
            self.assertTrue(phone.is_gate_copy(line), line)

    def test_off_is_byte_identical(self):
        self.assertEqual(phone.phone_consent_reask_text(phone.CONSENT_REASK_QUESTION),
                         phone.PHONE_CONSENT_REASK_QUESTION_TEXT)
        self.assertEqual(phone.PHONE_CONSENT_REASK_QUESTION_TEXT,
                         "Sure. It's a short screening call about your job application. "
                         "This call is recorded so the hiring team can review it. Is it okay if we carry on?")
        self.assertEqual(phone.phone_consent_faq_text(phone.CONSENT_FAQ_WHAT_ROLE, role_title=self.ROLE),
                         "It's about the Sales Program Advisor US role you applied for.")
        self.assertEqual(phone.PHONE_CONSENT_FAQ_ROLE_UNKNOWN_TEXT, "It's about your job application.")

    def test_the_reader_speaks_the_cold_copy(self):
        q = "What role is this?"
        decision, spoken = _read([q, "Yes."], role_title=self.ROLE, cold=True)
        self.assertEqual(decision, phone.CLASSIFY_HUMAN)
        self.assertTrue(spoken and all("appl" not in line for line in spoken), spoken)
        decision, spoken = _read([q, "Yes."], role_title=self.ROLE, cold=False)
        self.assertIn(phone.PHONE_CONSENT_REASK_QUESTION_TEXT, spoken)

    def test_identity_instruction_with_the_role_never_says_applied(self):
        self.assertNotIn("the person who applied", phone.phone_identity_instruction(None, self.ROLE))
        self.assertIn("the person who applied", phone.phone_identity_instruction(None))


class _NoticeClient(_RecordingClient):
    """``legacy``: no consent-start RPC, so the gate posts disclosure.delivered itself."""

    def __init__(self, sink, legacy=False):
        super().__init__(sink)
        self.kwargs: list[tuple[str, dict]] = []
        if legacy:
            self.consent_and_start_assessment = None

    async def post_event(self, _attempt, event_type, **kw):
        self.kwargs.append((event_type, dict(kw)))
        return await super().post_event(_attempt, event_type, **kw)


class GateW2(unittest.IsolatedAsyncioTestCase):
    async def gate(self, env, *, legacy=False):
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        client = _NoticeClient(h, legacy=legacy)
        with mock.patch.dict(os.environ, env),                 mock.patch.object(phone, "_default_phone_identity_inference", h.infer):
            await phone.run_phone_gate(
                attempt_id="a1", client=client,
                wait_for_participant=lambda: asyncio.sleep(0, result=object()),
                classify=h.classify, say=h.say, session_id="s1", epoch=1,
                next_candidate_turn=h.next_candidate_turn, speak_gate_line=h.speak_gate_line,
                mark_question_asked=h.mark_question_asked, candidate_name=NAME,
                compose_opening=mock.AsyncMock(return_value="A model consent line that must not be used."),
            )
        disclosure = [kw for event, kw in client.kwargs if event == "disclosure.delivered"]
        return h, disclosure

    async def test_on_speaks_the_fixed_line_never_a_model_draft(self):
        h, _ = await self.gate(ON)
        self.assertIn(LINE, h.spoken)
        self.assertNotIn(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT, h.spoken)
        self.assertFalse(any("must not be used" in line for line in h.spoken))
        # The committed gate transcript carries the exact (v2-only) line heard.
        self.assertTrue(any(LINE in str(turns) for turns in h.committed), h.committed)

    async def test_off_is_todays_gate(self):
        h, _ = await self.gate({**ON, "PHONE_CONSENT_AVAILABILITY": "off"})
        self.assertNotIn(LINE, h.spoken)
        self.assertIn(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT, h.spoken)  # the unverified draft falls back, as today

    async def test_the_disclosure_post_carries_the_new_version_only_when_on(self):
        _, disclosure = await self.gate(ON, legacy=True)
        self.assertEqual([kw.get("notice_version") for kw in disclosure], ["phone_consent_v2_availability"])
        _, disclosure = await self.gate({**ON, "PHONE_CONSENT_AVAILABILITY": "off"}, legacy=True)
        self.assertEqual([("notice_version" in kw) for kw in disclosure], [False])


class PostEventNoticeVersion(unittest.IsolatedAsyncioTestCase):
    async def test_an_older_api_refusing_the_key_gets_the_post_again_without_it(self):
        client = phone.PhoneEventClient.__new__(phone.PhoneEventClient)
        bodies: list[dict] = []
        ok = types.SimpleNamespace(status_code=200, json=lambda: {"ok": True, "status": "applied"})

        async def post(_path, body, _hint):
            bodies.append(dict(body))
            return phone._ERR_BUSINESS if "notice_version" in body else ok  # noqa: SLF001

        client._post = post  # noqa: SLF001
        with mock.patch.object(phone, "_response_json", lambda r: r.json()):
            outcome = await client.post_event("a1", "disclosure.delivered", epoch=1,
                                              notice_version="phone_consent_v2_availability")
        self.assertTrue(outcome.ok)
        self.assertEqual([("notice_version" in b) for b in bodies], [True, False])

    async def test_never_sent_on_another_event(self):
        client = phone.PhoneEventClient.__new__(phone.PhoneEventClient)
        bodies: list[dict] = []
        ok = types.SimpleNamespace(json=lambda: {"ok": True, "status": "applied"})

        async def post(_path, body, _hint):
            bodies.append(dict(body))
            return ok

        client._post = post  # noqa: SLF001
        with mock.patch.object(phone, "_response_json", lambda r: r.json()):
            await client.post_event("a1", "classify.human", epoch=1, notice_version="phone_consent_v2_availability")
        self.assertNotIn("notice_version", bodies[0])


if __name__ == "__main__":
    unittest.main()
