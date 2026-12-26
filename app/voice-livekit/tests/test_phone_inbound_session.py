"""M065: one inbound call through the REAL ``agent._run_phone_session`` and the
real gate: the join, the header check, the caller's SIP identity, the closings
the session itself speaks, and what is (never) logged.

The doubles are the shared ones of ``test_phone_gate`` / ``test_phone_sip_left``.
The digit runs stand for a caller's number; they are obviously made up.
"""

from __future__ import annotations

import asyncio
import contextlib
import io
import os
import re
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from tests import test_phone_gate as fixtures
from tests.test_phone_sip_left import _BY_NAME, _FAKE_RTC, _KIND_SIP, _Room

import persistence
import phone_inbound as inbound

agent = fixtures.agent_mod
phone = fixtures.phone

ROLE = "Learning Advisor"
CALLER_IDENTITY = "sip_+910000000000"  # what LiveKit would name the leg if the number leaked
CONSENT = phone.PHONE_CONSENT_AVAILABILITY_TEXT
DEFER = "candidate.deferred_pre_disclosure"


def context(bot_type="cold", **over):
    fields = dict(
        session_id=fixtures._SESSION_ID, candidate_id="c", role_id="r", candidate_name="Asha Rao",
        room_name=fixtures._PHONE_ROOM, status="scheduled", role_title=ROLE, interest_check=True,
        bot_type=bot_type, call_direction="inbound", inbound_dialled_before=True)
    fields.update(over)
    return persistence.WorkerContext(**fields)


def caller(attempt=fixtures._ATTEMPT_ID, identity=CALLER_IDENTITY):
    attributes = {"sip.phoneNumber": "+910000000000", "sip.callID": "9999999999"}
    if attempt is not None:
        attributes[inbound.ATTEMPT_ATTRIBUTE] = attempt.replace("-", "")
    return types.SimpleNamespace(identity=identity, kind=_KIND_SIP, attributes=attributes, disconnect_reason=1)


class Client(fixtures._AtomicEventClient):
    def __init__(self, **kw):
        super().__init__(state=fixtures._default_state(role_title=ROLE), **kw)
        self.unbridged: list[tuple[str, str]] = []
        self.deferrals: list = []

    async def end_inbound_unbridged(self, attempt_id, reason):
        self.unbridged.append((attempt_id, reason))
        return True

    async def post_event(self, attempt_id, event_type, *, inbound_deferral=None, **kw):
        if event_type == DEFER:
            self.deferrals.append(inbound_deferral)
        return await super().post_event(attempt_id, event_type, **kw)


class Session(fixtures._FakePhoneSession):
    audio_lines: list = []
    tts = types.SimpleNamespace(synthesize=None)

    def __init__(self, **kwargs):
        super().__init__(**kwargs)
        self.closed = False
        self.tts = types.SimpleNamespace(synthesize=self._synthesize)

    def _synthesize(self, text):
        async def stream():
            yield types.SimpleNamespace(frame=f"frame:{text}")
        return stream()

    async def _aclose_impl(self, *, reason=None, **_kwargs):
        self.closed = True

    async def aclose(self):
        await self._aclose_impl(reason="user_initiated")

    def say(self, text, **kwargs):
        if self.closed:
            raise RuntimeError("AgentSession isn't running")
        if "audio" in kwargs:
            Session.audio_lines.append(text)
        return super().say(text, **kwargs)


class Call:
    """Runs one leg; ``replies`` are the caller's turns before consent."""

    def __init__(self, replies=(), *, ctx=None, participants=None, consent=phone.CLASSIFY_HUMAN,
                 env=None, client=None, gate=None):
        self.replies = list(replies)
        self.context = ctx or context()
        self.client = client or Client()
        self.room = _Room(participants if participants is not None else [caller()])
        self.consent, self.env, self.gate = consent, env or {}, gate
        self.watched: list = []
        self.log = MagicMock()
        self.stdout = io.StringIO()

    async def run(self):
        ctx = fixtures.FakeCtx(fixtures._PHONE_ROOM)
        ctx.room = self.room
        Session.instances, Session.audio_lines = [], []
        fixtures._FakePhoneSession.instances = []
        fixtures._FakePhoneSession.default_answers = ["Yes, I am interested.", "Four years.", "Next month."]

        async def fresh_turn(*_a, **_k):
            return self.replies.pop(0) if self.replies else ""

        async def read_consent(*_a, **_k):
            return self.consent

        async def permitted():
            return None

        call = self

        class Recorder:
            active = False

            def __init__(self, _session):
                pass

            def watch_leg_end(self, _room, identity):
                call.watched.append(identity)

            def wire(self):
                return False

        patches = [
            patch.object(agent, "AgentSession", Session), patch.object(agent, "persistence", MagicMock()),
            patch.object(agent, "_livekit_rtc", lambda: _FAKE_RTC),
            patch.object(agent, "_delete_livekit_room", new_callable=AsyncMock),
            patch.object(agent, "_read_fresh_turn", fresh_turn),
            patch.object(agent, "_classify_phone_answer", read_consent),
            patch.object(agent, "_phone_recording_permitted", new=permitted),
            patch.object(agent, "SESSION_MAX_RESIDENCY_SEC", 0.3),
            patch.object(agent.recording, "recording_provider", lambda: "worker"),
            patch.object(agent.recording, "InWorkerRecorder", Recorder),
            patch.object(phone, "phone_participant_wait_sec", lambda: 0.05),
            patch.object(inbound, "HEADER_WAIT_SEC", 0.05),
            patch.dict(os.environ, {
                "PHONE_GATE_FLOW": "conversational", "PHONE_M036_BUNDLE": "on", "PHONE_INTEREST_CHECK": "on",
                "PHONE_BOT_TYPE_OPENERS": "on", "PHONE_INBOUND_MODE": "true", **self.env}),
        ]
        if self.gate is not None:
            patches.append(patch.object(phone, "run_phone_gate", self.gate))
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            stack.enter_context(contextlib.redirect_stdout(self.stdout))
            stack.enter_context(contextlib.redirect_stderr(self.stdout))
            result = await asyncio.wait_for(agent._run_phone_session(
                ctx, fixtures._PHONE_ROOM, fixtures._ATTEMPT_ID, fixtures._EPOCH,
                client=self.client, instruction_context=self.context), timeout=8)
            for _ in range(20):  # a scheduled guarded close finishes its step
                await asyncio.sleep(0.005)
        self.session = Session.instances[-1] if Session.instances else fixtures._FakePhoneSession.instances[-1]
        return result


class InboundCall(unittest.IsolatedAsyncioTestCase):
    async def test_the_opening_of_each_bot_type(self):
        for bot_type in ("cold", "warm", "reactivation"):
            with self.subTest(bot_type=bot_type):
                call = Call(["Hi, this is Asha."], ctx=context(bot_type))
                result = await call.run()
                self.assertTrue(result.assessment_allowed)
                opening = inbound.InboundOpening(dialled_before=True, role_title=ROLE)
                first = call.session.spoken[:2]
                self.assertEqual(first, ["Hello? Who's this?", inbound.matched_text("Asha", opening)])
                text = " ".join(call.session.spoken)
                self.assertIn(CONSENT, text)
                self.assertIn(inbound.reason_text(bot_type, ROLE), call.session.spoken)
                self.assertLess(text.index(CONSENT), text.index(inbound.reason_text(bot_type, ROLE)))
                self.assertEqual(call.client.event_types[:2], ["call.answered", "classify.human"])
                self.assertEqual(call.client.unbridged, [])

    async def test_the_pick_up_line_is_ready_before_the_caller_joins(self):
        call = Call(["Hi, this is Asha."], participants=[])
        asyncio.get_running_loop().call_later(
            0.02, lambda: call.room.remote_participants.update({CALLER_IDENTITY: caller()}))
        with patch.object(agent, "_PARTICIPANT_POLL_SEC", 0.005):
            await call.run()
        self.assertEqual(Session.audio_lines, [inbound.PICKUP_TEXT])

    async def test_the_callers_own_leg_is_the_one_watched(self):
        call = Call(["Hello?", "No."])
        await call.run()
        self.assertEqual(call.watched, [CALLER_IDENTITY])
        self.assertEqual(call.client.deferrals, ["wrong_person"])

    async def test_a_hang_up_by_the_caller_ends_the_gate(self):
        call = Call()

        async def gate(**kw):
            await kw["wait_for_participant"]()
            kw["gate_phase_out"]["answer_observed"] = True
            call.room.emit("participant_disconnected", list(call.room.remote_participants.values())[0])
            await asyncio.Event().wait()  # mid-line, as on a real call: only the close ends it
        call.gate = gate
        await call.run()
        self.assertEqual(call.client.event_types, ["sip.participant_left"])

    async def test_a_hang_up_while_the_header_is_awaited_is_seen(self):
        call = Call(["This is Asha."], participants=[caller(attempt=None)])
        leg = list(call.room.remote_participants.values())[0]
        leg.disconnect_reason = _BY_NAME["USER_UNAVAILABLE"]
        real = inbound.attempt_header_verdict

        def verdict(participant, attempt_id):
            if call.room.remote_participants:
                call.room.remote_participants.clear()
                call.room.emit("participant_disconnected", leg)
            return real(participant, attempt_id)
        with patch.object(inbound, "attempt_header_verdict", verdict):
            await call.run()
        self.assertEqual(call.client.event_types[-1], "sip.participant_left")
        self.assertNotIn("assessment.aborted", call.client.event_types)
        self.assertEqual(call.session.spoken, [])

    async def test_nobody_joins(self):
        call = Call(participants=[])
        result = await call.run()
        self.assertEqual(result.outcome, phone.GATE_NO_PARTICIPANT)
        self.assertEqual(call.client.unbridged, [(fixtures._ATTEMPT_ID, "worker_no_join")])
        self.assertEqual(call.client.event_types, [])
        self.assertEqual(call.session.spoken, [])

    async def test_the_attempt_header(self):
        call = Call(participants=[caller(attempt="0" * 32)])
        result = await call.run()
        self.assertFalse(result.assessment_allowed)
        self.assertEqual(call.client.unbridged, [(fixtures._ATTEMPT_ID, "header_mismatch")])
        self.assertEqual((call.client.event_types, call.session.spoken), ([], []))
        call = Call(["This is Asha."], participants=[caller(attempt=None)])
        self.assertTrue((await call.run()).assessment_allowed)
        self.assertEqual(call.client.unbridged, [])
        self.assertIn("attempt_header_absent", call.stdout.getvalue())

    async def test_no_log_line_holds_a_number_or_the_callers_name(self):
        for replies in (["This is Zebediah.", "No."], ["Hi, this is Asha."], []):
            call = Call(replies)
            await call.run()
            text = call.stdout.getvalue()
            self.assertIn("unknown_event", text)  # the capture works
            for line in text.splitlines():
                clean = re.sub(r"\d{4}-\d{2}-\d{2}T[\d:.]+Z?", "", line)
                self.assertNotRegex(clean, r"\d{7,}")
                self.assertNotRegex(clean, r"(?i)zebediah|asha\b|sip_\+")

    async def test_a_gate_that_ran_out_of_time_says_the_inbound_goodbye(self):
        async def gate(**kw):
            await kw["wait_for_participant"]()
            kw["gate_phase_out"]["answer_observed"] = True
            await asyncio.Event().wait()
        with patch.object(agent, "_phone_gate_wall_clock_seconds", lambda: 0.05):
            call = Call(gate=gate)
            await call.run()
        self.assertEqual(call.session.spoken, [inbound.DEFERRAL_GOODBYE_TEXT])
        self.assertEqual(call.client.deferrals, [None])

    async def test_a_lost_wrong_person_post_is_repeated_with_the_same_words(self):
        client = Client()
        real, calls = client.post_event, []

        async def post(attempt_id, event_type, **kw):
            if event_type == DEFER:
                calls.append((kw.get("inbound_deferral"), kw.get("recording_discarded")))
                if len(calls) == 1:
                    return phone.PhoneApiOutcome(False, error_category="transport")
            return await real(attempt_id, event_type, **kw)
        client.post_event = post
        await Call(["Hello?", "No."], client=client).run()
        self.assertEqual(calls, [("wrong_person", True)] * 2)

    async def test_the_settings_of_an_outbound_call_change_nothing(self):
        seen = {}

        async def gate(**kw):
            seen.update(kw)
            await kw["wait_for_participant"]()
            raise phone.PhoneParticipantGone("gone")
        outbound = context(call_direction=None)
        for env in ({}, {"PHONE_INBOUND_MODE": "banana", "PHONE_OUTBOUND_TIME_GREETING": "maybe",
                         "PHONE_INBOUND_TIME_GREETING": "??"}):
            seen.clear()
            await Call(ctx=outbound, env=env, gate=gate).run()
            self.assertNotIn("inbound", seen)
            self.assertNotIn("pick_outbound_greeting", seen)
            self.assertIsNotNone(seen["wait_for_answer"])
        await Call(ctx=outbound, env={"PHONE_OUTBOUND_TIME_GREETING": "on"}, gate=gate).run()
        self.assertIsInstance(seen["pick_outbound_greeting"](), inbound.Greeting)


class Entrypoint(unittest.IsolatedAsyncioTestCase):
    async def enter(self, ctx_fields, env, *, reads=None):
        """``reads``: what each read of the context gives, in order."""
        ctx = fixtures.FakeCtx(fixtures._PHONE_ROOM, dispatch=fixtures._dispatch_metadata())
        ctx.room = _Room([])
        posts = []

        async def unbridged(_self, attempt_id, reason):
            posts.append((attempt_id, reason))
            return True

        async def run(*_a, **_k):
            ctx.room.emit("participant_disconnected", caller())
        with patch.object(agent, "_phone_agent_name", return_value="p"), \
                patch.object(agent, "_livekit_rtc", lambda: _FAKE_RTC), \
                patch.object(agent, "WorkerContext", persistence.WorkerContext), \
                patch.object(persistence, "resolve_worker_context",
                             AsyncMock(side_effect=reads or [context(**ctx_fields)])) as read, \
                patch.object(agent, "persistence", persistence), \
                patch.object(agent, "INBOUND_CONTEXT_REREAD_WAIT_SEC", 0), \
                patch.object(agent, "INBOUND_CONTEXT_REREAD_TIMEOUT_SEC", 0.05), \
                patch.object(phone.PhoneEventClient, "post_event", AsyncMock()) as events, \
                patch.object(phone.PhoneEventClient, "end_inbound_unbridged", unbridged), \
                patch.object(agent, "_log", MagicMock()) as log, patch.dict(os.environ, env), \
                patch.object(agent, "_run_phone_session", AsyncMock(side_effect=run)) as session:
            await agent._run_phone_entrypoint(ctx, fixtures._PHONE_ROOM)
        events.assert_not_awaited()
        self.reads, self.session_call = read.await_count, session.await_args
        return session.await_count, posts, ctx, log

    async def test_only_the_inbound_server_takes_an_inbound_call(self):
        for value in ("", "false", "banana"):
            ran, posts, ctx, _ = await self.enter({}, {"PHONE_INBOUND_MODE": value})
            self.assertEqual((ran, posts, ctx.connected), (0, [(fixtures._ATTEMPT_ID, "worker_refused")], 0))
        ran, posts, _, log = await self.enter({}, {"PHONE_INBOUND_MODE": "true"})
        self.assertEqual((ran, posts), (1, []))
        busy = [c.kwargs for c in log.info.call_args_list if c.kwargs.get("error_category") == "inbound_worker_busy"]
        self.assertEqual(len(busy), 1)
        self.assertGreaterEqual(busy[0]["duration_sec"], 0)

    async def test_an_outbound_call_never_looks_at_it(self):
        for value in ("", "false", "banana"):
            ran, posts, _, log = await self.enter({"call_direction": None}, {"PHONE_INBOUND_MODE": value})
            self.assertEqual((ran, posts, self.reads), (1, [], 1))
            log.info.assert_not_called()

    REFUSED = [(fixtures._ATTEMPT_ID, "worker_refused")]

    async def test_the_inbound_server_never_runs_a_call_without_its_direction(self):
        """The API answers without a direction when its own read failed. That
        call must not open with the outbound words."""
        async def never():
            await asyncio.Event().wait()
        lost = context(call_direction=None)
        for name, reads in {
            "no direction twice": [lost, lost],
            "then an error": [lost, "context_api_error"],
            "then it raises": [lost, RuntimeError("down")],
            "then it hangs": [lost, never],
        }.items():
            with self.subTest(name):
                if reads[-1] is never:
                    answers = iter([lost])

                    async def read(*_a):
                        return next(answers, None) or await never()
                    reads = read
                ran, posts, ctx, _ = await self.enter({}, {"PHONE_INBOUND_MODE": "true"}, reads=reads)
                self.assertEqual((ran, posts, ctx.connected, self.reads), (0, self.REFUSED, 0, 2))

    async def test_a_context_that_cannot_be_read_is_handed_back(self):
        env = {"PHONE_INBOUND_MODE": "true", "WORKER_CONTEXT_RESOLVE_ATTEMPTS": "1"}
        for reads in (["context_not_found"], [RuntimeError("down")]):
            ran, posts, ctx, _ = await self.enter({}, env, reads=reads)
            self.assertEqual((ran, posts, ctx.connected), (0, self.REFUSED, 0))
        ran, posts, _, _ = await self.enter(
            {}, {**env, "PHONE_INBOUND_MODE": ""}, reads=["context_not_found"])
        self.assertEqual((ran, posts), (0, []))  # an outbound worker: as before

    async def test_a_direction_found_on_the_second_read_is_the_normal_call(self):
        found = context()
        ran, posts, _, _ = await self.enter(
            {}, {"PHONE_INBOUND_MODE": "true"}, reads=[context(call_direction=None), found])
        self.assertEqual((ran, posts, self.reads), (1, [], 2))
        self.assertIs(self.session_call.kwargs["instruction_context"], found)


if __name__ == "__main__":
    unittest.main()
