"""A "stop calling me" said just before the line ends must not be lost.

The caller's last words reach the worker as an STT final, but the turn hook (or
the gate's reader) acts on them only later. When the line ends in between, the
teardown reads the words nobody acted on with TODAY'S word rules and posts
`candidate.opt_out`. A stop said after the last question is noted, and posted
once the completion is behind us, so the finished screening keeps its result.

Known limit, pinned below: words whose final never arrives are lost. Sarvam
sends no interims and closes a segment about a second after the last word.

No candidate data appears anywhere: every utterance is synthetic.
"""

from __future__ import annotations

import asyncio
import types
import unittest
from unittest.mock import AsyncMock, patch

from tests import test_phone_gate as fixtures
from tests import test_phone_midcall_opt_out as midcall
from tests import test_phone_sip_left as sip_left


agent_mod = fixtures.agent_mod
phone = fixtures.phone

_STOP = "Stop calling me. Do not call this number again."

#: Answers with stop words in them that are no request to stop. Each is
#: followed by a dropped line and must post nothing.
_HARMLESS = (
    "I had to stop working there because of the timings.",
    "I had to stop working there.",
    "They stopped the project last year.",
    "I stopped calling when the target was over.",
    "I used to stop at fifty calls a day.",
    "My manager told me to stop calling after eight.",
    "The customer said stop calling me.",
    "Some customers say do not call me again.",
    "When a customer says stop calling me, I say sorry and close the call.",
    "People tell us never call me again, and we mark them.",
    "They said remove my number from your list.",
    "If a lead says take me off your list, I update the CRM.",
    "He said don't call me again.",
    "I would handle someone who says stop calling this number politely.",
    "I never said stop calling me.",
    "It's not like I want you to stop calling me.",
    "Don't stop, please go on.",
    "Please don't stop the interview.",
    "The calls stop at seven in the evening.",
    "I can't stop thinking about sales.",
    "We stop calling a lead after three tries.",
    "We were told to not call customers on Sunday.",
    "I do not call after nine.",
    "I had to stop my studies for a year.",
    "Stop calling me at work, call me in the evening.",
    "Don't call me again today, I am free tomorrow.",
    "Stop calling me now, I am driving.",
    "Please don't call me again before six.",
    "The process will stop if the client says no.",
    "Around fifty calls, and then we stop.",
    "I removed my number from the old portal.",
    "I took my name off the list for the night shift.",
    "Non-stop calling, about a hundred a day.",
    "My notice period will stop in May.",
    "No, I don't want to stop here, let's continue.",
)

#: The same idea at the name and consent steps, read by the gate's own rule.
_HARMLESS_GATE = (
    "Yes, this is me.",
    "I had to stop working there.",
    "Wait, stop, who is this?",
    "Stop, stop, one second please.",
    "Can you stop for a minute?",
    "Please don't stop, go ahead.",
    "The line stopped, can you repeat?",
    "Sorry, wrong number.",
    "Don't call me now, I am driving.",
    "Don't call me tomorrow, call me on Monday.",
    "Call me later.",
    "I am busy, I have to stop here.",
    "Bus stop, I am at the bus stop.",
    "No.",
    "Who gave you my number?",
)


def _hook_like_the_sdk(agent):
    """The turn hook as the SDK calls it: through the agent's own method."""
    async def run(text, message, turn_ctx):
        await agent.on_user_turn_completed(turn_ctx, message)
    return run


def _final(text, final=True):
    return types.SimpleNamespace(transcript=text, is_final=final)


# ── During the questions ────────────────────────────────────────────────


class _ScreeningCase(midcall._OrchestratorCase):
    """The REAL coordinator; the test plays the transcript handler's part."""

    async def _start(self, **kwargs):
        self.words = phone.CallerWords()
        with patch.object(phone, "CallerWords", return_value=self.words):
            c = await midcall._make_coordinator(**kwargs)
        c.speech_first_audio.set()  # the bot's question was heard
        return c

    async def _turn(self, c, text):
        hook = c.agent._on_user_turn
        real, c.agent = c.agent, types.SimpleNamespace(_on_user_turn=_hook_like_the_sdk(c.agent))
        try:
            return await super()._turn(c, text)
        finally:
            c.agent = real
            self.assertIs(c.agent._on_user_turn, hook)

    def _codes(self, c):
        return self._categories(c.log, "phone_unacted_stop")


class TestStopThenHangUpDuringTheQuestions(_ScreeningCase):
    async def test_an_unread_stop_is_posted(self):
        c = await self._start()
        self.words.on_final(_STOP)
        await self._hang_up(c)
        self._assert_opted_out(c)
        self.assertEqual(self._codes(c), ["screening"])

    async def test_the_rest_of_a_bare_dont_call_me_counts_when_the_line_drops(self):
        for rest, expected in (("Now, I'm driving.", []), ("Please.", ["candidate.opt_out"])):
            with self.subTest(rest):
                c = await self._start()
                self.words.on_final("Don't call me.")
                await self._turn(c, "Don't call me.")
                c.speech_first_audio.clear()  # nothing of the goodbye was heard
                self.words.on_final(rest)
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, expected)

    async def test_no_words_from_the_call_reach_a_log(self):
        c = await self._start()
        self.words.on_final(_STOP)
        await self._hang_up(c)
        logged = str(c.log.mock_calls).lower()
        self.assertNotIn("stop calling", logged)
        self.assertNotIn("this number again", logged)

    async def test_no_final_before_the_close_posts_nothing(self):
        # THE LIMIT: the last word was under about a second old, so no text
        # exists. Today's result, kept visible here.
        c = await self._start()
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, [])

    async def test_the_kill_switch_keeps_todays_behaviour(self):
        with patch.dict(phone.os.environ, {"PHONE_MIDCALL_OPT_OUT": "off"}):
            c = await self._start()
            self.words.on_final(_STOP)
            await self._hang_up(c)
        self.assertEqual(c.client.event_types, [])

    async def test_harmless_stop_words_and_a_dropped_line_post_nothing(self):
        self.assertGreaterEqual(len(_HARMLESS), 30)
        for text in _HARMLESS:
            with self.subTest(text):
                c = await self._start()
                self.words.on_final(text)
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, [])

    async def test_a_decline_or_a_withdrawal_is_out_of_scope(self):
        for text in ("I'm not interested.", "I want to withdraw my application."):
            with self.subTest(text):
                c = await self._start()
                self.words.on_final(text)
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, [])

    async def test_words_the_hook_already_handled_never_count_again(self):
        c = await self._start()
        text = "About fifty calls a day."
        self.words.on_final(text)
        await self._turn(c, text)
        self.assertEqual(self.words.text, "")
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, [])

    async def test_a_cancelled_hook_leaves_the_words_unread(self):
        c = await self._start()
        self.words.on_final(_STOP)

        with patch.object(phone, "classify_midcall_withdrawal",
                          side_effect=asyncio.CancelledError):
            with self.assertRaises(asyncio.CancelledError):
                await _hook_like_the_sdk(c.agent)(
                    _STOP, types.SimpleNamespace(text_content=_STOP),
                    types.SimpleNamespace(items=[]),
                )
        await self._hang_up(c)
        self._assert_opted_out(c)

    async def test_the_second_half_of_a_sentence_keeps_its_first_half(self):
        # "The customers said" was handled, no bot audio since, then the rest.
        for first, second, expected in (
            ("The customers always said", "stop calling me.", []),
            ("Please do not", "call me again.", ["candidate.opt_out"]),
        ):
            with self.subTest(first):
                c = await self._start()
                self.words.on_final(first)
                await self._turn(c, first)
                self.assertFalse(c.speech_first_audio.is_set())
                self.words.on_final(second)
                await self._hang_up(c)
                self.assertEqual(c.client.event_types, expected)

    async def test_a_new_answer_after_bot_audio_stands_alone(self):
        c = await self._start()
        first = "The customers always said no."
        self.words.on_final(first)
        await self._turn(c, first)
        c.speech_first_audio.set()
        self.words.on_final(_STOP)
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, ["candidate.opt_out"])

    async def test_an_unread_stop_outranks_an_earlier_callback_request(self):
        c = await self._start()
        text = "Can you call me back later? Now is not a good time."
        self.words.on_final(text)
        await self._turn(c, text)
        c.speech_first_audio.set()
        self.words.on_final(_STOP)
        await self._hang_up(c)
        self.assertEqual(c.client.event_types, ["candidate.opt_out"])

    async def test_an_armed_opt_out_is_posted_once(self):
        c = await self._start()
        self.words.on_final(_STOP)
        await self._turn(c, _STOP)
        await self._hang_up(c)
        self._assert_opted_out(c)
        self.assertEqual(self._codes(c), [])


# ── After the last question ─────────────────────────────────────────────


class TestStopAfterTheLastQuestion(unittest.IsolatedAsyncioTestCase):
    """Real past call: "do you have any questions for me?" / "Can you please
    stop calling me?" / "Of course" — and nothing was recorded."""

    async def _qna(self, *, complete=None, outcomes=None):
        self.words = phone.CallerWords()
        case = fixtures.TestBoundedCandidateQna()
        with patch.object(phone, "CallerWords", return_value=self.words):
            agent, session, _state, client, hooks = await case._enter_qna()
        if complete is not None:
            client._complete = complete
        client._outcomes.update(outcomes or {})
        order = client.order = []
        real_complete, real_post = client.complete_assessment, client.post_event

        async def complete_assessment(*args, **kwargs):
            order.append("complete")
            return await real_complete(*args, **kwargs)

        async def post_event(attempt_id, event_type, **kwargs):
            order.append(event_type)
            return await real_post(attempt_id, event_type, **kwargs)

        client.complete_assessment = complete_assessment
        client.post_event = post_event
        hooks["speech_first_audio"].set()
        hooks["on_native_turn"] = _hook_like_the_sdk(agent)
        self.case = case
        self.addCleanup(hooks["log_patch"].stop)
        return client, hooks

    async def _say(self, hooks, text):
        self.words.on_final(text)
        out = await self.case._qna_turn(hooks, text)
        hooks["speech_first_audio"].set()
        return out

    async def _hang_up(self, hooks):
        hooks["close_event"].set()
        hooks["agent_listening"].set()
        with patch.object(agent_mod, "_delete_livekit_room", new_callable=AsyncMock):
            return await asyncio.wait_for(hooks["task"], timeout=5)

    async def test_the_stop_is_posted_only_after_the_completion(self):
        client, hooks = await self._qna()
        await self._say(hooks, "Can you please stop calling me if possible?")
        self.assertEqual(client.order, [])
        await self._say(hooks, "No, that's all, thanks")
        await self.case._finish(hooks)
        self.assertEqual(
            client.order, ["complete", "assessment.completed", "candidate.opt_out"])

    async def test_the_bots_words_do_not_change(self):
        text = "Can you please stop calling me if possible?"
        _, hooks = await self._qna()
        with_rule, _ = await self._say(hooks, text)
        await self.case._stop(hooks)
        with patch.dict(phone.os.environ, {"PHONE_MIDCALL_OPT_OUT": "off"}):
            _, hooks = await self._qna()
            without_rule, _ = await self._say(hooks, text)
            await self.case._stop(hooks)
        self.assertEqual(with_rule, without_rule)

    async def test_a_stop_said_over_the_goodbye_is_posted_too(self):
        client, hooks = await self._qna()
        await self._say(hooks, "No, that's all, thanks")
        self.words.on_final("Please stop calling me.")  # no hook ever runs for it
        await self.case._finish(hooks)
        self.assertEqual(
            client.order, ["complete", "assessment.completed", "candidate.opt_out"])

    async def test_no_stop_means_no_extra_post(self):
        client, hooks = await self._qna()
        await self._say(hooks, "How large is the team?")
        await self._say(hooks, "No, that's all, thanks")
        await self.case._finish(hooks)
        self.assertEqual(client.order, ["complete", "assessment.completed"])

    async def test_harmless_stop_words_after_the_last_question(self):
        for text in _HARMLESS:
            with self.subTest(text):
                client, hooks = await self._qna()
                await self._say(hooks, text)
                self.assertFalse(self.words.stop_noted)
                await self.case._stop(hooks)
                self.assertNotIn("candidate.opt_out", client.order)

    async def test_queued_scoring_hands_the_stop_to_the_caller(self):
        client, hooks = await self._qna(
            complete=phone.PhoneApiOutcome(False, phone.ASSESSMENT_QUEUED_STATUS))
        await self._say(hooks, "Please stop calling me.")
        await self._say(hooks, "No, that's all, thanks")
        await self.case._finish(hooks)
        # Scoring still runs: a post here would cancel the screening.
        self.assertEqual(client.order, ["complete"])
        self.assertTrue(self.words.stop_noted)

    async def test_an_unconfirmed_completion_still_keeps_the_stop(self):
        client, hooks = await self._qna(
            complete=phone.PhoneApiOutcome(False, "completion_failed"))
        await self._say(hooks, "Please stop calling me.")
        await self._say(hooks, "No, that's all, thanks")
        await self.case._finish(hooks)
        self.assertEqual(client.order[-1], "candidate.opt_out")
        self.assertNotIn("assessment.completed", client.order)

    async def test_a_drop_completes_the_session_first_then_posts_the_stop(self):
        for read in (True, False):
            with self.subTest(hook_ran=read):
                client, hooks = await self._qna()
                if read:
                    await self._say(hooks, "Please stop calling me.")
                else:
                    self.words.on_final("Please stop calling me.")
                await self._hang_up(hooks)
                self.assertEqual(client.order, ["complete", "candidate.opt_out"])

    async def test_a_failing_completion_on_a_drop_never_costs_the_stop(self):
        client, hooks = await self._qna()

        async def broken(*_args, **_kwargs):
            raise ConnectionError("gone")

        client.complete_assessment = broken
        await self._say(hooks, "Please stop calling me.")
        await self._hang_up(hooks)
        self.assertEqual(client.order, ["candidate.opt_out"])

    async def test_a_drop_without_a_stop_is_todays_disconnect(self):
        client, hooks = await self._qna()
        await self._say(hooks, "How large is the team?")
        await self._hang_up(hooks)
        self.assertEqual(client.order, [])

    async def test_the_kill_switch_covers_this_too(self):
        with patch.dict(phone.os.environ, {"PHONE_MIDCALL_OPT_OUT": "off"}):
            client, hooks = await self._qna()
            await self._say(hooks, "Please stop calling me.")
            await self._hang_up(hooks)
        self.assertEqual(client.order, [])


class TestStopAfterQueuedScoring(unittest.IsolatedAsyncioTestCase):
    """The whole session on a queue deployment: hold, completion, then stop."""

    async def _run(self, *, outcomes=None, hold="5"):
        client = fixtures.FakeEventClient(
            complete=phone.PhoneApiOutcome(False, phone.ASSESSMENT_QUEUED_STATUS),
            outcomes=outcomes,
        )
        words = phone.CallerWords()
        words.stop_noted = True
        owner = _owner_of("_run_session")()
        with patch.object(phone, "CallerWords", return_value=words), \
             patch.object(phone, "PHONE_QUEUED_SCORING_POLL_SEC", 0.01), \
             patch.dict(phone.os.environ, {"PHONE_QUEUED_SCORING_HOLD_SEC": hold}):
            await owner._run_session(answers=("Yes, that's fine.",), client=client)
        return client

    async def test_the_stop_follows_the_completion(self):
        client = await self._run()
        self.assertEqual(
            client.event_types[-2:], ["assessment.completed", "candidate.opt_out"])

    async def test_an_exhausted_hold_still_posts_the_stop(self):
        client = await self._run(
            outcomes={"assessment.completed": phone.PhoneApiOutcome(
                False, "assessment_missing")},
            hold="0.05",
        )
        self.assertEqual(client.event_types[-1], "candidate.opt_out")
        self.assertEqual(client.event_types.count("candidate.opt_out"), 1)

    async def test_a_hang_up_the_coordinator_never_tears_down(self):
        for text, expected in ((_STOP, 1), ("I had to stop working there.", 0)):
            with self.subTest(text):
                client = fixtures.FakeEventClient()

                async def gone(*_args, text=text, **kwargs):
                    kwargs["caller_words"].on_final(text)
                    raise phone.PhoneParticipantGone("gone")

                with patch.object(agent_mod, "_run_native_phone_screening", gone):
                    await _owner_of("_run_session")()._run_session(
                        answers=("Yes, that's fine.",), client=client)
                self.assertEqual(client.event_types.count("candidate.opt_out"), expected)


def _owner_of(name):
    """The test class in test_phone_gate that drives a queue-owned session."""
    wanted = "test_queue_owned_scoring_holds_the_lease_and_posts_terminal"
    for value in vars(fixtures).values():
        if isinstance(value, type) and wanted in vars(value) and hasattr(value, name):
            return value
    raise AssertionError(f"no owner of {name}")


# ── The name step and the consent step ──────────────────────────────────


class _GateCase(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        sip_left._Session.wedge_say = True

    async def _drop(self, *finals, phases=("answered",), before=None, outcomes=None):
        """Answer, say the words, hang up: the real session and teardown."""
        h = sip_left._Harness()
        h.client._outcomes.update(outcomes or {})

        def before_wedge(kwargs):
            for name in phases:
                kwargs["gate_phase_out"][name] = True
            session = fixtures._FakePhoneSession.instances[-1]
            if before is not None:
                before(session)
            for item in finals:
                event = item if not isinstance(item, str) else _final(item)
                session.handlers["user_input_transcribed"](event)

        await h.run(sip_left._wedged_gate(h, before_wedge=before_wedge), drive=h.disconnect)
        return h


class TestStopThenHangUpAtTheGate(_GateCase):
    async def test_an_unread_stop_is_posted_instead_of_the_departure(self):
        for text in (
            _STOP, "Stop calling me.", "Don't call me.", "Please don't call me again.",
            "Remove my number.",
        ):
            with self.subTest(text):
                h = await self._drop(text)
                self.assertEqual(h.client.event_types, ["candidate.opt_out"])

    async def test_wrong_number_with_a_stop_is_a_stop(self):
        h = await self._drop("Wrong number, stop calling me.")
        self.assertEqual(h.client.event_types, ["candidate.opt_out"])

    async def test_harmless_words_keep_todays_departure(self):
        for text in _HARMLESS_GATE:
            with self.subTest(text):
                h = await self._drop(text)
                self.assertEqual(h.client.event_types, ["sip.participant_left"])

    async def test_no_final_before_the_close_keeps_the_departure(self):
        # THE LIMIT again: no text, so nothing to act on.
        h = await self._drop()
        self.assertEqual(h.client.event_types, ["sip.participant_left"])

    async def test_an_interim_is_never_read(self):
        # The phone STT sends none; if one ever comes it is not evidence here.
        h = await self._drop(_final(_STOP, final=False))
        self.assertEqual(h.client.event_types, ["sip.participant_left"])

    async def test_words_the_bot_answered_never_count_again(self):
        def answered(session):
            session.handlers["user_input_transcribed"](_final("Don't call me now."))
            capture_read(session)
            session.handlers["agent_state_changed"](
                types.SimpleNamespace(new_state="speaking"))

        real = agent_mod._new_gate_turn_capture
        captures = []

        def capture(emit):
            captures.append(real(lambda _turn: None))  # the reader took the turn
            return captures[-1]

        def capture_read(_session):
            captures[-1].on_commit("Don't call me now.", None)

        with patch.object(agent_mod, "_new_gate_turn_capture", side_effect=capture):
            h = await self._drop("Yes.", before=answered)
        self.assertEqual(h.client.event_types, ["sip.participant_left"])

    async def _said_over_our_line(self, words, *later, durable=False):
        """The reader skipped ``words`` as older than its question; we speak on."""
        real = agent_mod._new_gate_turn_capture
        captures = []

        def capture(emit):
            captures.append(real(lambda _turn: None))
            return captures[-1]

        def says(session, text):
            session.handlers["user_input_transcribed"](_final(text))
            captures[-1].on_commit(text, None)
            session.handlers["agent_state_changed"](types.SimpleNamespace(new_state="speaking"))

        h = sip_left._Harness()

        def before(kwargs):
            session = fixtures._FakePhoneSession.instances[-1]
            kwargs["gate_phase_out"]["answered"] = True
            says(session, words)
            for text in later:
                if durable:
                    kwargs["gate_phase_out"]["consent_durable"] = True
                says(session, text)

        drive = h.disconnect if not durable else (
            lambda: asyncio.ensure_future(fixtures._FakePhoneSession.instances[-1].aclose()))
        with patch.object(agent_mod, "_new_gate_turn_capture", side_effect=capture):
            await h.run(sip_left._wedged_gate(h, before_wedge=before), drive=drive)
        return h.client.event_types

    async def test_a_stop_said_over_our_own_line_is_posted(self):
        for words in ("Stop calling me.", "Don't call me again.", "Mera number delete karo."):
            with self.subTest(words):
                self.assertEqual(await self._said_over_our_line(words), ["candidate.opt_out"])
                self.assertEqual(await self._said_over_our_line(words, "Hello?"), ["candidate.opt_out"])
        for words in ("Hello?", "Don't call me now.", "The person you are calling is not available. Please try again later.",
                      "The number you have dialled has asked not to be disturbed. Please call later."):
            with self.subTest(words):
                self.assertEqual(await self._said_over_our_line(words), ["sip.participant_left"])

    async def test_a_later_consent_starts_clean(self):
        self.assertEqual(await self._said_over_our_line("Stop calling me.", "Yes, go ahead.", durable=True), [])

    async def test_a_line_starting_over_an_unread_stop_keeps_it(self):
        def talked_over(session):
            session.handlers["user_input_transcribed"](_final(_STOP))
            session.handlers["agent_state_changed"](
                types.SimpleNamespace(new_state="speaking"))

        h = await self._drop(before=talked_over)
        self.assertEqual(h.client.event_types, ["candidate.opt_out"])

    async def test_after_durable_consent_the_questions_rule_reads(self):
        for text, expected in (
            (_STOP, ["candidate.opt_out"]),
            ("Don't call me.", ["candidate.opt_out"]),
            ("Don't call me now.", []),
            ("Yes, go ahead.", []),
        ):
            with self.subTest(text):
                h = sip_left._Harness()

                def before(kwargs, h=h, text=text):
                    kwargs["gate_phase_out"].update(answered=True, consent_durable=True)
                    session = fixtures._FakePhoneSession.instances[-1]
                    session.handlers["user_input_transcribed"](_final(text))

                await h.run(
                    sip_left._wedged_gate(h, before_wedge=before),
                    drive=lambda: asyncio.ensure_future(
                        fixtures._FakePhoneSession.instances[-1].aclose()),
                )
                self.assertEqual(h.client.event_types, expected)
                if expected:
                    # In call now: the attempt's own epoch, never the gate's.
                    self.assertIsNone(h.client.calls[-1][2]["epoch"])

    async def test_the_words_never_reach_a_log(self):
        h = await self._drop(_STOP)
        self.assertNotIn("stop calling", str(h.log.mock_calls).lower())
        self.assertIn("phone_unacted_stop", str(h.log.mock_calls))


class TestAnsweredIsRepeatedBeforeTheOptOut(_GateCase):
    """The database takes an opt-out only from an answered attempt, so when no
    `call.answered` was confirmed it is posted once more, first."""

    async def test_unconfirmed_answer(self):
        h = await self._drop(_STOP, phases=())
        self.assertEqual(h.client.event_types, ["call.answered", "candidate.opt_out"])

    async def test_a_failed_repeat_never_blocks_the_opt_out(self):
        h = await self._drop(
            _STOP, phases=(),
            outcomes={"call.answered": phone.PhoneApiOutcome(
                False, error_category="timeout")},
        )
        self.assertEqual(h.client.event_types, ["call.answered", "candidate.opt_out"])

    async def test_the_stop_the_gate_itself_failed_to_post(self):
        h = await self._drop(phases=("terminal_requested:candidate.opt_out",))
        self.assertEqual(h.client.event_types, ["call.answered", "candidate.opt_out"])

    async def test_other_terminals_are_untouched(self):
        h = await self._drop("Yes, this is me.", phases=())
        self.assertEqual(h.client.event_types, ["sip.participant_left"])


# ── The buffer itself ───────────────────────────────────────────────────


class TestCallerWords(unittest.TestCase):
    def test_a_call_may_bring_its_own_reader(self):
        read = []

        def never(text):
            read.append(text)

        own, usual = phone.CallerWords(never), phone.CallerWords()
        for words in (own, usual):
            words.on_final(_STOP)
        self.assertFalse(own.is_midcall_stop(continued=False))
        self.assertEqual(read, [_STOP])
        self.assertTrue(usual.is_midcall_stop(continued=False))

    def test_a_turn_takes_its_own_finals_and_what_came_before(self):
        w = phone.CallerWords()
        for text in ("Yes.", "I know him.", "Stop calling me."):
            w.on_final(text)
        w.acted_on("I know him.", continued=False)
        self.assertEqual(w.text, "Stop calling me.")

    def test_a_turn_of_two_finals(self):
        w = phone.CallerWords()
        for text in ("About fifty", "calls a day.", "No"):
            w.on_final(text)
        w.acted_on("About fifty calls a day.", continued=False)
        self.assertEqual(w.text, "No")

    def test_a_short_word_never_matches_inside_another(self):
        w = phone.CallerWords()
        w.on_final("no")
        w.acted_on("i know that", continued=False)
        self.assertEqual(w.text, "no")

    def test_it_is_bounded(self):
        w = phone.CallerWords()
        for _ in range(500):
            w.on_final("word " * 100)
        self.assertLessEqual(len(w.text), 20_000)

    def test_its_repr_holds_no_words(self):
        w = phone.CallerWords()
        w.on_final(_STOP)
        self.assertNotIn("calling", repr(w))


if __name__ == "__main__":
    unittest.main()
