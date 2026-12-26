"""M065: the inbound opening through the REAL ``phone.run_phone_gate``.

Typed caller turns in, spoken lines and posted events out. Synthetic people
only; no number appears anywhere.
"""

from __future__ import annotations

import asyncio
import os
import types
import unittest
from datetime import datetime, timezone
from unittest import mock

from tests import gate_replay as _gr  # noqa: F401 — installs the SDK stub first
from tests.test_phone_conversational_gate import _GateHarness

import agent as agent_mod  # noqa: E402
import gate_judge  # noqa: E402
import phone  # noqa: E402
import phone_inbound as inbound  # noqa: E402

NAME = "Priya Sharma"
ROLE = "Learning Advisor"
CO = "Interview Kickstart"
WHO = f"This is Christy from the hiring team at {CO}."
CONSENT = ("This call is recorded so the hiring team can review it. Are you available right now? "
           "Is it okay to continue?")
CLOSED = f"Thanks for calling back. {WHO} We tried reaching this number earlier. Am I speaking to Priya?"
MATCHED = f"Hi Priya, thanks for calling back. {WHO} We tried reaching you about the {ROLE} role."
YES_LINE = f"Thanks, Priya. We called about the {ROLE} role."
DEFER = "candidate.deferred_pre_disclosure"
EVENING = datetime(2026, 12, 28, 12, 30, tzinfo=timezone.utc)  # 18:00 in India


class _Client:
    """Records posts in order; ``answered`` scripts the `call.answered` posts."""

    def __init__(self, answered=None):
        self.posts: list[tuple[str, dict]] = []
        self.answered = list(answered or [])
        self.gate_turns: list[dict] = []
        self.bookings = 0

    async def post_event(self, _attempt, event_type, **kw):
        await asyncio.sleep(0)
        self.posts.append((event_type, {k: v for k, v in kw.items() if v not in (None, False)}))
        if event_type == "call.answered" and self.answered:
            return self.answered.pop(0)
        return phone.PhoneApiOutcome(ok=True, status=phone.EVENT_STATUS_APPLIED)

    async def commit_gate_turns(self, _session, turns, _key):
        self.gate_turns = list(turns)
        return types.SimpleNamespace(ok=True)

    async def consent_and_start_assessment(self, _attempt, _session, _epoch):
        self.posts.append(("CONSENT_AND_START", {}))
        return types.SimpleNamespace(
            ok=True, role_title=ROLE, status="ok", assessment_id="as1", plan=None, questions=(),
            cursor=0, role_focus=None, gate_recorded=True)

    async def propose_callback(self, *_a, **_k):
        self.bookings += 1
        return phone.PhoneApiOutcome(ok=False, status="slot_full")

    def names(self):
        return [name for name, _ in self.posts]

    def kw(self, event):
        return [kw for name, kw in self.posts if name == event]


class InboundGate(unittest.IsolatedAsyncioTestCase):
    async def gate(self, replies, *, opener=None, verdicts=(), judge=None, consent=phone.CLASSIFY_HUMAN,
                   durable=None, answered=None, say=None, phase_out=None, opening=None, **over):
        h = _GateHarness(replies=replies, verdicts=list(verdicts))
        client = _Client(answered)
        fields = {"dialled_before": True, "role_title": ROLE, **(opening or {})}

        heard: list[str] = []

        async def classify():
            h.classify_calls += 1
            if consent == phone.CLASSIFY_CALLBACK_REQUESTED:
                heard.append("Can you call me later?")
            return consent

        async def judge_identity(reply):
            return (judge or {}).get(reply)

        kwargs = dict(
            attempt_id="a1", client=client, session_id="s1", epoch=1,
            wait_for_participant=lambda: asyncio.sleep(0, result=object()),
            classify=classify, say=say or h.say, next_candidate_turn=h.next_candidate_turn,
            next_callback_turn=h.next_candidate_turn, mark_question_asked=h.mark_question_asked,
            classify_gate_reply=agent_mod.classify_answer_text,
            judge_identity=judge_identity if judge is not None else None,
            candidate_name=NAME, post_call_answered=True, interest_check=True, reason_role_title=ROLE,
            opener_type=opener, gate_phase_out=phase_out,
            fetch_durable_consent=(lambda: asyncio.sleep(0, result=durable)),
            inbound=inbound.InboundOpening(**fields), consent_reply_out=heard,
        )
        kwargs.update(over)
        with mock.patch.object(phone, "_default_phone_identity_inference", h.infer):
            result = await phone.run_phone_gate(**kwargs)
            await asyncio.sleep(0)
        self.h, self.client = h, client
        return result

    # ── the whole path, by bot type ──

    async def test_a_given_name_leads_to_consent_then_each_bots_reason(self):
        for opener in ("cold", "warm", "reactivation"):
            with self.subTest(opener=opener):
                result = await self.gate(["Hi, this is Priya."], opener=opener)
                self.assertEqual(self.h.spoken, [
                    "Hello? Who's this?", MATCHED, CONSENT, inbound.reason_text(opener, ROLE)])
                self.assertTrue(result.assessment_allowed)
                self.assertTrue(result.interest_open)
                self.assertTrue(result.role_opening_spoken)
                self.assertEqual(self.client.names(),
                                 ["call.answered", "classify.human", "CONSENT_AND_START"])
                self.assertEqual(result.events.count("classify.human"), 1)

    async def test_the_role_is_never_said_before_the_name_check(self):
        await self.gate(["I got a missed call from this number.", "Yes, speaking."])
        self.assertEqual(self.h.spoken[:4], ["Hello? Who's this?", CLOSED, YES_LINE, CONSENT])
        for line in self.h.spoken[:2]:
            self.assertNotIn(ROLE, line)

    async def test_an_untyped_agent_keeps_todays_fixed_role_line(self):
        result = await self.gate(["This is Priya."], interest_check=False)
        self.assertEqual(self.h.spoken[-1], phone.phone_role_opening_text(ROLE))
        self.assertFalse(result.interest_open)

    async def test_no_dial_on_record_and_the_time_greeting(self):
        await self.gate(["Priya"], opening={"dialled_before": False})
        self.assertEqual(self.h.spoken[1],
                         f"Hi Priya, thanks for calling back. {WHO} This line is about the {ROLE} role.")
        await self.gate(["Priya"], opening={"time_greeting": True, "clock": lambda: EVENING})
        self.assertEqual(self.h.spoken[1], "Good evening, Priya. Thanks for calling back. "
                                           f"{WHO} We tried reaching you about the {ROLE} role.")

    async def test_no_usable_name_or_role_leaves_no_gap_in_a_line(self):
        await self.gate(["Hello?", "Yes, speaking."], candidate_name="")
        self.assertIn("Am I speaking to the right person?", self.h.spoken[1])
        self.assertEqual(self.h.spoken[2], CONSENT)

    # ── silence ──

    async def test_silence_speaks_the_three_checks_then_a_plain_deferral(self):
        result = await self.gate([])
        self.assertEqual(self.h.spoken, [
            "Hello? Who's this?", f"Hello? {WHO} Who's this?", phone.PHONE_SILENCE_PROMPT_TEXT,
            phone.PHONE_SILENCE_SECOND_NUDGE_TEXT, phone.PHONE_SILENCE_GOODBYE_TEXT])
        self.assertEqual(self.client.kw(DEFER), [{"epoch": 1}])
        self.assertFalse(result.not_the_candidate)

    async def test_a_reply_after_the_second_line_is_read(self):
        await self.gate(["", "Priya"])
        self.assertEqual(self.h.spoken[2], MATCHED)

    # ── a wish to stop, at every step before consent ──

    async def test_stop_calling_me_is_always_an_opt_out(self):
        for replies in (["Stop calling me."], ["Who is this?", "Please stop calling me."],
                        ["This is Priya, don't call me again."],
                        ["This is Priya, but I'm driving, call me later.", "Actually, stop calling me."]):
            with self.subTest(replies=replies):
                result = await self.gate(replies)
                self.assertEqual(result.outcome, phone.CLASSIFY_OPT_OUT)
                self.assertEqual(self.client.names()[-1], "candidate.opt_out")
                self.assertEqual(self.client.names()[0], "call.answered")
                self.assertEqual(self.h.spoken[-1], phone.PHONE_OPT_OUT_TEXT)

    async def test_an_opt_out_only_the_judge_hears_and_one_at_consent(self):
        text = "Take my details off whatever this is, never again."
        await self.gate([text], judge={text: gate_judge.INTENT_OPT_OUT})
        self.assertEqual(self.client.names()[-1], "candidate.opt_out")
        await self.gate(["Priya"], consent=phone.CLASSIFY_OPT_OUT)
        self.assertEqual(self.client.names()[-1], "candidate.opt_out")

    async def test_an_end_request_ends_without_promising_a_call(self):
        text = "No no, leave it, I will cut the call."
        await self.gate([text], judge={text: gate_judge.INTENT_END_CALL})
        self.assertEqual(self.client.kw(DEFER), [{"epoch": 1}])
        self.assertEqual(self.h.spoken[-1], phone.PHONE_CANDIDATE_END_TEXT)

    async def test_a_plain_name_costs_no_judge_call(self):
        asked = []

        async def judge(reply):
            asked.append(reply)
        await self.gate(["This is Priya."], judge_identity=judge)
        self.assertEqual(asked, [])

    # ── somebody else ──

    async def test_a_stop_from_a_stranger_counts_and_their_recording_is_not_kept(self):
        for replies, discarded in (
                (["No, this isn't Priya. Please stop calling this number."], True),
                (["Hello?", "Wrong number. Stop calling me."], True),
                (["Hello?", "I am her father, don't ever call here again."], True),
                (["Stop calling me."], False),
                (["This is Priya. Stop calling me."], False),
                (["Hello?", "Yes, this is Priya. Never call me again."], False)):
            with self.subTest(replies=replies):
                result = await self.gate(replies)
                self.assertEqual(result.outcome, "opt_out")
                self.assertEqual(self.client.kw("candidate.opt_out"), [
                    {"epoch": 1, **({"recording_discarded": True} if discarded else {})}])
                self.assertEqual(result.not_the_candidate, discarded)

    async def test_wrong_person_discards_and_never_suppresses(self):
        cases = (
            (["This is Ravi.", "No, this is Ravi."], ["other_person"], None),
            (["Hello?", "No."], ["unclear"], None),
            (["Who's this?", "Sorry, wrong number."], [], None),
            (["Hello?", "She is my sister."], [], {"She is my sister.": gate_judge.INTENT_WRONG_PERSON}),
        )
        for replies, verdicts, judge in cases:
            with self.subTest(replies=replies):
                phases: dict = {}
                result = await self.gate(replies, verdicts=verdicts, judge=judge, phase_out=phases)
                self.assertEqual(self.client.kw(DEFER), [
                    {"epoch": 1, "recording_discarded": True, "inbound_deferral": "wrong_person"}])
                self.assertNotIn("candidate.wrong_number", self.client.names())
                self.assertTrue(result.not_the_candidate)
                self.assertFalse(result.recording_allowed)
                self.assertEqual(self.h.spoken[-1], inbound.WRONG_PERSON_TEXT)
                self.assertFalse(any(ROLE in line for line in self.h.spoken))
                self.assertEqual(phases.get("inbound_deferral"), "wrong_person")
                self.assertEqual(self.client.gate_turns, [])

    async def test_wrong_number_or_machine_read_at_consent_never_reach_the_server(self):
        await self.gate(["Priya"], consent=phone.CLASSIFY_WRONG_NUMBER)
        self.assertEqual(self.client.kw(DEFER)[0]["inbound_deferral"], "wrong_person")
        await self.gate(["Priya"], consent=phone.CLASSIFY_MACHINE)
        self.assertNotIn("classify.machine", self.client.names())
        self.assertEqual(self.client.kw(DEFER), [{"epoch": 1}])
        self.assertEqual(self.h.spoken[-1], inbound.DEFERRAL_GOODBYE_TEXT)

    async def test_an_unread_answer_is_asked_once_then_ends_kindly(self):
        for answer, repeat in (("Sorry?", [inbound.repeat_question_text("Priya")]), ("", [])):
            with self.subTest(answer=answer):
                await self.gate(["Hello?", answer], verdicts=["unclear"])
                self.assertEqual(self.h.spoken[1:], [CLOSED, *repeat, inbound.DEFERRAL_GOODBYE_TEXT])
                self.assertEqual(self.client.kw(DEFER), [{"epoch": 1}])

    # ── another time ──

    async def test_busy_is_told_to_the_server_only_for_a_known_caller(self):
        await self.gate(["This is Priya, I'm driving, call me later."])
        self.assertEqual(self.h.spoken[1], MATCHED)
        self.assertEqual(self.client.kw(DEFER)[0].get("inbound_deferral"), "busy")
        self.assertNotIn(phone.PHONE_CALLBACK_DEFERRAL_TEXT, self.h.spoken)
        await self.gate(["Hello?", "Not here right now, she is out."], verdicts=["unavailable"])
        self.assertEqual(self.client.kw(DEFER)[0].get("inbound_deferral"), "wrong_person")
        self.assertEqual(self.h.spoken[-1], inbound.WRONG_PERSON_TEXT)
        await self.gate(["Hello?", "Call me later."], verdicts=["unavailable"])
        self.assertEqual(self.client.kw(DEFER), [{"epoch": 1}])
        self.assertEqual(self.h.spoken[-1], inbound.DEFERRAL_GOODBYE_TEXT)

    async def test_yes_but_busy_counts_as_known(self):
        answer = "Yes, but I'm driving, call me later."
        await self.gate(["Hello?", answer], judge={answer: gate_judge.INTENT_NOT_NOW_BUSY})
        self.assertEqual(self.client.kw(DEFER)[0].get("inbound_deferral"), "busy")

    async def test_somebody_who_opted_out_never_enters_the_call_back_conversation(self):
        for replies, consent in ((["This is Priya, call me later."], phone.CLASSIFY_HUMAN),
                                 (["This is Priya."], phone.CLASSIFY_CALLBACK_REQUESTED)):
            with self.subTest(replies=replies):
                await self.gate(replies, consent=consent, opening={"no_dial": True})
                self.assertEqual(self.h.spoken[-1], inbound.BUSY_NO_DIAL_TEXT)
                self.assertEqual(self.client.kw(DEFER), [{"epoch": 1}])
                self.assertEqual(self.client.bookings, 0)

    # ── picking up a call that was cut off ──

    def durable(self):
        return types.SimpleNamespace(ok=True, gate_recorded=True, role_title=ROLE, status="ok")

    async def test_a_cut_off_call_resumes_with_no_second_consent(self):
        for replies in (["This is Priya."], ["Hello?", "Yes, speaking."]):
            with self.subTest(replies=replies):
                result = await self.gate(replies, durable=self.durable())
                self.assertEqual(self.h.spoken[-1], inbound.RESUME_TEXT)
                self.assertNotIn(CONSENT, self.h.spoken)
                self.assertEqual(self.h.classify_calls, 0)
                self.assertTrue(result.assessment_allowed)
                self.assertTrue(result.role_opening_spoken)
                self.assertIn("consent.resumed", self.client.names())

    async def test_a_cut_off_call_is_never_resumed_for_somebody_else(self):
        result = await self.gate(["This is Ravi.", "No."], verdicts=["other_person"], durable=self.durable())
        self.assertFalse(result.assessment_allowed)
        self.assertNotIn("consent.resumed", self.client.names())
        self.assertNotIn(inbound.RESUME_TEXT, self.h.spoken)

    # ── the event order the server needs ──

    async def test_classify_human_waits_for_a_confirmed_answer(self):
        lost = phone.PhoneApiOutcome(ok=False, error_category="transport")
        await self.gate(["Priya"], answered=[lost])
        self.assertEqual(self.client.names()[:3], ["call.answered", "call.answered", "classify.human"])
        await self.gate(["Priya"], answered=[lost, lost])
        self.assertNotIn("classify.human", self.client.names())

    async def test_a_hang_up_during_a_closing_is_not_an_error(self):
        spoken = []

        async def say(text):
            spoken.append(text)
            if text == inbound.WRONG_PERSON_TEXT:
                raise phone.PhoneParticipantGone("gone")
        result = await self.gate(["Hello?", "No."], verdicts=["unclear"], say=say)
        self.assertTrue(result.not_the_candidate)
        self.assertEqual(self.client.names().count(DEFER), 1)

    async def test_no_log_line_carries_a_name_or_the_callers_words(self):
        with mock.patch.object(phone._log, "info") as info, mock.patch.object(phone._log, "warn") as warn:
            await self.gate(["This is Zebediah calling.", "No, Zebediah."], verdicts=["other_person"])
        text = repr(info.call_args_list + warn.call_args_list)
        self.assertNotRegex(text, r"(?i)zebediah|priya")

    async def test_outbound_never_runs_any_of_it(self):
        with mock.patch.dict(os.environ, {"PHONE_GATE_FLOW": "conversational"}):
            await self.gate(["Yes, this is Priya."], verdicts=["self"], inbound=None)
        self.assertFalse(any(inbound.is_inbound_copy(line) for line in self.h.spoken), self.h.spoken)
        self.assertNotIn("classify.human", self.client.names()[:self.client.names().index("CONSENT_AND_START")])


class Deferral(unittest.IsolatedAsyncioTestCase):
    """`post_event(inbound_deferral=…)`, and the older API that refuses it."""

    def client(self, answers):
        client = phone.PhoneEventClient(api_base="http://api.invalid")
        bodies = []

        async def post(_path, body, _hint):
            bodies.append(dict(body))
            return answers.pop(0)
        client._post = post
        return client, bodies

    async def test_a_400_is_repeated_once_without_the_field(self):
        client, bodies = self.client([phone._ERR_BUSINESS, phone._ERR_BUSINESS])
        await client.post_event("a1", DEFER, epoch=1, inbound_deferral="busy")
        self.assertEqual([b.get("inbound_deferral") for b in bodies], ["busy", None])
        self.assertEqual({k: v for k, v in bodies[0].items() if k != "inbound_deferral"}, bodies[1])

    async def test_other_failures_and_other_events_do_not(self):
        client, bodies = self.client([phone._ERR_TRANSPORT])
        await client.post_event("a1", DEFER, epoch=1, inbound_deferral="busy")
        self.assertEqual(len(bodies), 1)
        for event, value in (("candidate.opt_out", "busy"), (DEFER, "nonsense")):
            client, bodies = self.client([phone._ERR_TRANSPORT])
            await client.post_event("a1", event, epoch=1, inbound_deferral=value)
            self.assertNotIn("inbound_deferral", bodies[0])

    async def test_the_unbridged_post(self):
        client, bodies = self.client([object()])
        self.assertTrue(await client.end_inbound_unbridged("a1", "worker_no_join"))
        self.assertEqual(bodies, [{"reason": "worker_no_join"}])
        self.assertFalse(await client.end_inbound_unbridged("a1", "made_up"))
        client, _ = self.client([phone._ERR_TRANSPORT, object()])
        self.assertTrue(await client.end_inbound_unbridged("a1", "worker_refused"))
        client, _ = self.client([phone._ERR_TRANSPORT, phone._ERR_TRANSPORT])
        self.assertFalse(await client.end_inbound_unbridged("a1", "worker_refused"))


class CallbackFlow(unittest.IsolatedAsyncioTestCase):
    """After consent: the same two rules, in the screening's call-back turn."""

    async def turn(self, no_dial):
        flow = phone.CallbackFlowState(
            conversational=True, inbound=inbound.InboundOpening(no_dial=no_dial))
        client = _Client()
        return await phone.run_callback_turn(
            flow, client, "a1", "Can you call me later please?", now=EVENING), client

    async def test_no_dial_ends_at_once(self):
        decision, client = await self.turn(True)
        self.assertTrue(decision.terminal)
        self.assertEqual(decision.spoken, inbound.BUSY_NO_DIAL_TEXT)
        self.assertEqual(decision.sub_reason, "inbound_no_dial")
        self.assertEqual(client.bookings, 0)

    async def test_otherwise_the_conversation_is_todays(self):
        decision, _ = await self.turn(False)
        flow = phone.CallbackFlowState(conversational=True)
        today = await phone.run_callback_turn(
            flow, _Client(), "a1", "Can you call me later please?", now=EVENING)
        self.assertEqual((decision.spoken, decision.terminal), (today.spoken, today.terminal))


#: Every fixed line that says our team will contact them again.
WILL_CONTACT = (
    phone._SCHEDULE_TERMINAL_TAIL, phone.PHONE_CALLBACK_DEFERRAL_TEXT,
    "The team will follow up with you directly.", "The team will follow up to confirm a time.",
    "The team will follow up with you to fix a time.", inbound.BUSY_TEXT,
)


class _AgentBase:
    def __init__(self, *_a, **_k):
        pass


class NoDialPromisesNothing(unittest.IsolatedAsyncioTestCase):
    """`inbound_no_dial`: whatever the calendar would answer, before or after
    consent, no line may say that somebody will get in touch."""

    STATUSES = ("version_conflict", "engagement_terminal", "some_new_refusal", "slot_full", "window_closed",
                "phone_callback_proposal_error")
    TURNS = ("Can you call me later?", "Tomorrow at 3 pm", "Day after at 4 pm", "Friday 5 pm", "11 am", "Yes")

    def client(self, status):
        client = _Client()

        async def propose(*_a, **_k):
            client.bookings += 1
            return phone.PhoneApiOutcome(ok=False, status=status), None
        client.propose_callback = propose
        return client

    async def spoken_after_consent(self, status, no_dial, conversational):
        flow = phone.CallbackFlowState(
            conversational=conversational, inbound=inbound.InboundOpening(no_dial=no_dial))
        lines, client = [], self.client(status)
        for text in self.TURNS:
            decision = await phone.run_callback_turn(flow, client, "a1", text, now=EVENING)
            lines.append(decision.spoken)
            if decision.terminal:
                break
        return lines, client

    def promised(self, lines):
        return [text for text in WILL_CONTACT if any(text in line for line in lines)]

    async def test_after_consent(self):
        heard = set()
        for status in self.STATUSES:
            for conversational in (True, False):
                with self.subTest(status=status, conversational=conversational):
                    lines, client = await self.spoken_after_consent(status, True, conversational)
                    self.assertEqual(lines, [inbound.BUSY_NO_DIAL_TEXT])
                    self.assertEqual((self.promised(lines), client.bookings), ([], 0))
                    lines, _ = await self.spoken_after_consent(status, False, conversational)
                    heard.update(self.promised(lines))
        # The same turns do reach these lines for somebody we may call.
        self.assertLessEqual({phone._SCHEDULE_TERMINAL_TAIL, inbound.BUSY_TEXT}, heard)

    async def test_the_booking_tool_of_the_rollback_mode(self):
        for status in self.STATUSES:
            said = []

            async def say(text):
                said.append(text)
            client = self.client(status)
            agent = phone.phone_agent_class(_AgentBase)("x", client=client, attempt_id="a1", say=say)
            await agent.propose_callback("2027-01-05T15:00:00+05:30")
            agent._inbound_no_dial = True
            before = len(said)
            await agent.propose_callback("2027-01-05T15:00:00+05:30")
            self.assertEqual(said[before:], [inbound.BUSY_NO_DIAL_TEXT])
            self.assertEqual(client.bookings, 1)

    async def test_before_consent(self):
        case = InboundGate()
        for status in self.STATUSES:
            for replies, consent in (
                (["This is Priya, call me later.", *self.TURNS], phone.CLASSIFY_HUMAN),
                (["Hello?", "Yes, but call me later.", *self.TURNS], phone.CLASSIFY_HUMAN),
                (["This is Priya.", *self.TURNS], phone.CLASSIFY_CALLBACK_REQUESTED),
            ):
                with self.subTest(status=status, first=replies[0]):
                    client = self.client(status)
                    await case.gate(replies, consent=consent, opening={"no_dial": True}, client=client)
                    self.assertEqual(self.promised(case.h.spoken), [])
                    self.assertEqual(case.h.spoken[-1], inbound.BUSY_NO_DIAL_TEXT)
                    self.assertEqual(client.bookings, 0)


class OutboundGreeting(unittest.IsolatedAsyncioTestCase):
    async def opener(self, pick, *, drafts=None, reason=ROLE):
        h = _GateHarness(replies=["Yes, this is Priya."], verdicts=["self"])
        seen = []

        async def compose(instruction):
            seen.append(instruction)
            return drafts.pop(0) if drafts else None
        with mock.patch.dict(os.environ, {"PHONE_GATE_FLOW": "conversational"}), \
                mock.patch.object(phone, "_default_phone_identity_inference", h.infer):
            await phone.run_phone_gate(
                attempt_id="a1", client=_Client(), session_id="s1", epoch=1,
                wait_for_participant=lambda: asyncio.sleep(0, result=object()),
                classify=h.classify, say=h.say, next_candidate_turn=h.next_candidate_turn,
                compose_gate_line=compose, mark_question_asked=h.mark_question_asked,
                candidate_name=NAME, interest_check=True, reason_role_title=reason,
                pick_outbound_greeting=pick)
        return h.spoken[0], seen

    async def test_off_is_todays_opener_and_instruction(self):
        line, seen = await self.opener(None)
        self.assertEqual(line, f"Hi, this is Christy from {CO}, calling about the {ROLE} role. "
                               "Am I speaking to Priya?")
        self.assertEqual(seen[0], phone.phone_identity_instruction(NAME, reason_role=ROLE))
        self.assertIn("Do NOT use a time-of-day greeting", seen[0])

    async def test_on_says_the_word_and_after_eight_the_apology(self):
        picks = []

        def pick():
            picks.append(1)
            return inbound.Greeting("Good evening", True)
        line, seen = await self.opener(pick)
        self.assertEqual(line, f"Good evening, this is Christy from {CO}. Sorry to call a little late. "
                               f"I'm calling about the {ROLE} role. Am I speaking to Priya?")
        self.assertEqual(len(picks), 1)
        self.assertIn('Open with exactly "Good evening"', seen[0])
        self.assertIn('"Sorry to call a little late."', seen[0])
        self.assertNotIn("Do NOT use a time-of-day greeting", seen[0])

    async def test_a_draft_with_the_wrong_part_of_day_is_never_spoken(self):
        pick = lambda: inbound.Greeting("Good afternoon")  # noqa: E731
        bad = f"Good morning, this is Christy from {CO}, calling about the {ROLE} role. Am I speaking to Priya?"
        line, _ = await self.opener(pick, drafts=[bad])
        self.assertTrue(line.startswith("Good afternoon, "), line)
        good = f"Good afternoon, Christy here from {CO} about the {ROLE} role. Am I speaking to Priya?"
        line, _ = await self.opener(pick, drafts=[good])
        self.assertEqual(line, good)

    async def test_a_broken_clock_or_no_role_is_todays_opener(self):
        def broken():
            raise RuntimeError("clock")
        line, _ = await self.opener(broken)
        self.assertTrue(line.startswith("Hi, this is Christy"))
        line, _ = await self.opener(lambda: inbound.Greeting("Good evening"), reason=None)
        self.assertEqual(line, phone.phone_identity_text(NAME))


if __name__ == "__main__":
    unittest.main()
