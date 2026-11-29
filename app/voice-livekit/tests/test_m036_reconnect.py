"""M036 S16: natural reconnect (PHONE_NATURAL_RECONNECT). Synthetic data only.

A leg whose gate APPLIED `consent.resumed` speaks one continuity line instead
of the cold role handoff, asks only the question still owed at the server
cursor (rephrased while the line plays), and never takes a bare rejoin
acknowledgement as a screening answer. A fresh, refused or fail-open leg, a
leg with nothing owed, and every OFF profile (including master OFF with the
child ON) keep the baseline lines and trace. Real coordinator, fake session,
fake client, no providers.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

from tests import test_phone_gate as fixtures
from tests import test_phone_overlap_merge as overlap_tests
from tests.test_phone_preloop_close import _NativeHarness, _PreloopSession, _state

agent_mod = fixtures.agent_mod
phone = fixtures.phone

ROLE = "Sales Program Advisor"
ON = {"PHONE_M036_BUNDLE": "on", "PHONE_NATURAL_RECONNECT": "on"}
OFF = {"PHONE_M036_BUNDLE": "off", "PHONE_NATURAL_RECONNECT": "off"}
MASTER_OFF = {"PHONE_M036_BUNDLE": "off", "PHONE_NATURAL_RECONNECT": "on"}
CHILD_OFF = {"PHONE_M036_BUNDLE": "on", "PHONE_NATURAL_RECONNECT": "off"}
BASELINE_PROFILES = (OFF, MASTER_OFF, CHILD_OFF, {})
CONTINUITY = phone.PHONE_RECONNECT_CONTINUITY_TEXT
FIXED_ROLE = phone.phone_role_opening_text(ROLE)
RESUMED_EVENTS = ["call.answered", phone.CONSENT_RESUMED_EVENT]
ANSWER = "I have five years in inside sales, mostly education products."


def _reconnect_rephrase(text, **_kwargs):
    return f"Picking that back up: {text}"


def _resumed_result(events=None, allowed=True):
    return phone.PhoneGateResult(
        phone.CLASSIFY_HUMAN, assessment_allowed=allowed,
        events=list(RESUMED_EVENTS if events is None else events),
    )


class TestReconnectLogAllowlist(overlap_tests.TestNewLogCallsUseOnlyAllowlistedKeys):
    WATCHED = {"phone_reconnect_seam", "phone_turn_drop"}


class TestFlagsAndWiring(unittest.TestCase):
    def test_both_literal_flags_must_be_trimmed_on(self):
        for master in (None, "", "off", "false", "invalid", "ON", " on "):
            for child in (None, "", "off", "false", "1", "ON", " on "):
                with self.subTest(master=master, child=child), \
                        patch.dict(os.environ, {}, clear=True):
                    if master is not None:
                        os.environ["PHONE_M036_BUNDLE"] = master
                    if child is not None:
                        os.environ["PHONE_NATURAL_RECONNECT"] = child
                    self.assertEqual(
                        phone.phone_natural_reconnect_enabled(),
                        master in ("ON", " on ") and child in ("ON", " on "))

    def test_voice_only_dark_wiring(self):
        worker = Path(__file__).resolve().parents[1]
        root = worker.parents[1]
        flag = "PHONE_NATURAL_RECONNECT"
        schema = json.loads((root / "config/environment.schema.json").read_text(encoding="utf-8"))
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][flag],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(flag, schema["components"]["api"]["variables"])
        self.assertIn(flag + "=off", (worker / ".env.example").read_text(encoding="utf-8"))
        self.assertIn(flag + ' = "off"', (worker / "fly.phone.toml").read_text(encoding="utf-8"))
        self.assertNotIn(flag, (worker / "fly.toml").read_text(encoding="utf-8"))
        self.assertIn('os.getenv("PHONE_NATURAL_RECONNECT")',
                      (worker / "phone.py").read_text(encoding="utf-8"))

    def test_browser_and_r1_never_read_the_slice(self):
        worker = Path(__file__).resolve().parents[1]
        for name in ("prompting.py", "r1_session.py", "r1_prompts.py"):
            path = worker / name
            if path.exists():
                text = path.read_text(encoding="utf-8")
                self.assertNotIn("PHONE_NATURAL_RECONNECT", text)
                self.assertNotIn("PHONE_OPENING_SEAM", text)


class TestLegScopedItemIds(unittest.IsolatedAsyncioTestCase):
    """Lane D (S16): every leg of one session restarted its per-item ids at
    `phone-item-1` / `phone-gate-item-1`. The server dedups transcript rows on
    (session, source_item_id), so a reconnect leg's rows that reused a leg-1 id
    were silently dropped as duplicates (S12 `late_old_leg_events` and
    `reconnect_during_correction`: `conflicting_duplicate_item`). With S16 ON
    the ids carry a tag of the leg (attempt + dispatch epoch); OFF they are the
    inherited ids byte for byte."""

    BASE_ID = r"^phone-(gate-)?item-\d+$"

    def setUp(self):
        self._harness = fixtures.TestPhoneSessionFlow()
        self._harness.setUp()
        for cleanup in getattr(self._harness, "_cleanups", []):
            self.addCleanup(cleanup[0], *cleanup[1], **cleanup[2])

    async def _leg_ids(self, profile, epoch):
        client = fixtures.FakeEventClient()
        with patch.dict(os.environ, profile), patch.object(fixtures, "_EPOCH", epoch):
            result, client, *_ = await self._harness._run_session(
                answers=("Yes, that's fine.",), client=client)
        self.assertTrue(result.assessment_allowed)
        ids = [t["source_item_id"] for t in client.item_turns]
        self.assertTrue(ids, "the leg persisted no item")
        self.assertEqual(len(ids), len(set(ids)))
        return ids

    async def test_on_two_legs_of_one_session_never_share_an_item_id(self):
        first = await self._leg_ids(ON, 3)
        second = await self._leg_ids(ON, 4)
        self.assertEqual(set(first) & set(second), set())
        for ident in first + second:
            self.assertRegex(ident, r"^[A-Za-z0-9_.:-]{1,200}$")  # the API's id contract
            self.assertRegex(ident, r"^phone-(gate-)?item-L[0-9a-f]{12}-\d+$")
        # Stable within a leg: the same leg always yields the same ids, so a
        # redelivered item still converges on its original row.
        self.assertEqual(first, await self._leg_ids(ON, 3))

    async def test_baseline_profiles_keep_the_inherited_ids(self):
        for profile in BASELINE_PROFILES:
            with self.subTest(profile=profile):
                first = await self._leg_ids(profile, 3)
                second = await self._leg_ids(profile, 4)
                for ident in first + second:
                    self.assertRegex(ident, self.BASE_ID)
                # The inherited collision, documented: OFF is unchanged.
                self.assertTrue(set(first) & set(second))


class TestPureRules(unittest.TestCase):
    def test_only_an_applied_resume_is_a_resumed_leg(self):
        self.assertTrue(phone.phone_leg_consent_resumed(_resumed_result()))
        # Fresh call (disclosure path), fail-open resume (event not applied),
        # refused resume (terminal / superseded), and garbage.
        self.assertFalse(phone.phone_leg_consent_resumed(_resumed_result(
            ["call.answered", "disclosure.delivered", "consent.granted"])))
        self.assertFalse(phone.phone_leg_consent_resumed(_resumed_result(["call.answered"])))
        self.assertFalse(phone.phone_leg_consent_resumed(_resumed_result(allowed=False)))
        self.assertFalse(phone.phone_leg_consent_resumed(None))
        self.assertFalse(phone.phone_leg_consent_resumed(types.SimpleNamespace(events="x")))

    def test_continuity_line_is_ordinary_fixed_copy(self):
        self.assertTrue(phone.is_gate_copy(CONTINUITY))
        self.assertNotIn("?", CONTINUITY)
        self.assertEqual(phone.phone_generated_question_act_count(CONTINUITY), 0)
        lowered = CONTINUITY.lower()
        for word in ("record", "consent", "agree", "permission", "opt", "ai "):
            self.assertNotIn(word, lowered)
        self.assertIn("cut off", lowered)
        # Not Legal copy: none of the disclosure / refusal lines is touched.
        self.assertNotIn(CONTINUITY, {phone.PHONE_DISCLOSURE_TEXT, phone.PHONE_OPT_OUT_TEXT,
                                      phone.PHONE_REFUSED_TEXT})

    def test_rejoin_ack_classifier(self):
        for text in ("Yes", "Yeah, I can hear you.", "Okay sure", "Haan ji", "Hello?",
                     "Yes yes, go ahead", "Sorry, the network dropped.", "No problem.",
                     "Hi Christy, I'm back.",
                     # Common Indian-English rejoin checks (review finding 1).
                     "Hello, can you hear me?", "Haan ji bolo", "Haan boliye",
                     "Yes, tell me", "I'm listening", "Am I audible?",
                     "Is my voice clear?", "Yes, loud and clear.",
                     "Yes, I can hear you clearly.", "Hello? Are you there?"):
            with self.subTest(text=text):
                self.assertTrue(phone.phone_reconnect_rejoin_ack(text))
        for text in ("No", "No.", "I'm busy right now", "Can you call me later?",
                     "Please stop calling", "I don't want to continue", ANSWER,
                     "Five years.", "", None,
                     "yes " * 9):
            with self.subTest(text=text):
                self.assertFalse(phone.phone_reconnect_rejoin_ack(text))

    def test_rejoin_window_and_disarm(self):
        seam = phone.phone_reconnect_seam_state()
        self.assertFalse(phone.phone_reconnect_rejoin_ack_turn(seam, "Yes", None))
        seam.update(leg=True, rejoin_open=True)
        self.assertTrue(phone.phone_reconnect_rejoin_ack_turn(seam, "Yes", None))
        seam.update(rejoin_open=False, q1_started_ms=10_000)
        # Speech that began before the owed question: still the rejoin.
        self.assertTrue(phone.phone_reconnect_rejoin_ack_turn(seam, "Okay", 9_000))
        # Speech after the question began, or with no anchor: an answer.
        self.assertFalse(phone.phone_reconnect_rejoin_ack_turn(seam, "Yes", 10_500))
        self.assertFalse(phone.phone_reconnect_rejoin_ack_turn(seam, "Yes", None))
        # Real words end the window for good (a later "yes" may confirm them).
        seam.update(rejoin_open=True)
        self.assertFalse(phone.phone_reconnect_rejoin_ack_turn(seam, "I'm busy now", None))
        self.assertTrue(seam["disarmed"])
        self.assertFalse(phone.phone_reconnect_rejoin_ack_turn(seam, "Yes", 9_000))

    def test_resume_context_off_is_byte_identical_on_swaps_only_the_trailer(self):
        turns = [
            {"speaker": "bot", "text": "What is your notice period?"},
            {"speaker": "candidate", "text": "Two months. Sorry, actually one month."},
        ] * 6  # more than the bound: only the last RESUME_MAX_TURNS survive
        baseline = phone.render_resume_context(turns)
        for profile in BASELINE_PROFILES:
            with self.subTest(profile=profile), patch.dict(os.environ, profile, clear=True):
                self.assertEqual(phone.phone_resume_context_for_leg(turns), baseline)
                self.assertEqual(phone.phone_resume_context_for_leg([]), "")
        with patch.dict(os.environ, ON, clear=True):
            on = phone.phone_resume_context_for_leg(turns)
            self.assertEqual(phone.phone_resume_context_for_leg([]), "")
        head = baseline.rsplit("\n", 1)[0]
        self.assertTrue(on.startswith(head + "\n"))
        self.assertEqual(on.count("Candidate: Two months. Sorry, actually one month."),
                         phone.RESUME_MAX_TURNS // 2)
        self.assertNotIn("Briefly re-establish the role", on)
        self.assertIn("do not greet the candidate again", on)

    def test_instructions_prompt_off_equals_baseline(self):
        state = fixtures._default_state(role_title=ROLE, turns=[
            {"speaker": "bot", "text": "What is your notice period?"},
            {"speaker": "candidate", "text": "One month."},
        ])
        with patch.dict(os.environ, OFF, clear=True):
            off = agent_mod._phone_instructions_text(state)
        with patch.dict(os.environ, MASTER_OFF, clear=True):
            master_off = agent_mod._phone_instructions_text(state)
        with patch.dict(os.environ, ON, clear=True):
            on = agent_mod._phone_instructions_text(state)
        self.assertEqual(off, master_off)
        self.assertIn(phone.render_resume_context(state.turns), off)
        self.assertNotEqual(on, off)
        self.assertEqual(on.split("EARLIER IN A PREVIOUS PHONE LEG")[0],
                         off.split("EARLIER IN A PREVIOUS PHONE LEG")[0])

    def test_reconnect_question_rephrase_fail_safe(self):
        planned = "What is your notice period?"

        async def run(reply=None, exc=None):
            async def infer(_instruction):
                if exc is not None:
                    raise exc
                return reply
            return await phone.phone_rephrase_reconnect_question(planned, infer=infer)

        self.assertEqual(asyncio.run(run(exc=asyncio.TimeoutError())), planned)
        self.assertEqual(asyncio.run(run("Two things? Yes? Really?")), planned)
        self.assertEqual(asyncio.run(run("Hi again! What is your notice period?")), planned)
        # The continuity line already apologised: a second "sorry" is refused.
        for reply in ("Sorry about that! What is your notice period?",
                      "Oh, apologies for that. What is your notice period?",
                      "So sorry, what is your notice period?"):
            with self.subTest(reply=reply):
                self.assertEqual(asyncio.run(run(reply)), planned)
        self.assertEqual(asyncio.run(run("Let's jump right in — what's your notice period?")),
                         "What's your notice period?")
        self.assertEqual(asyncio.run(phone.phone_rephrase_reconnect_question("")), "")
        instruction = phone.phone_reconnect_question_instruction(planned)
        self.assertIn(planned, instruction)
        self.assertIn("do NOT greet", instruction)


class _ReconnectHarness(_NativeHarness):
    def __init__(self, session, *, state, result, **kwargs):
        super().__init__(session, state=state, **kwargs)
        self.result = result
        self.reconnect = AsyncMock(side_effect=_reconnect_rephrase)

    async def run(self):
        with patch.object(phone, "phone_rephrase_reconnect_question", self.reconnect):
            return await super().run()


class TestPreloop(unittest.IsolatedAsyncioTestCase):
    async def _run(self, profile, *, result=None, state=None, session=None):
        session = session or _PreloopSession()
        h = _ReconnectHarness(session, state=state or _state(),
                              result=result or _resumed_result())
        with patch.dict(os.environ, profile):
            out = await h.run()
        return h, out

    async def test_on_resumed_leg_one_continuity_line_then_the_owed_question(self):
        h, _ = await self._run(ON)
        owed = h.state.question_at(h.state.cursor)
        self.assertEqual(h.session.spoken, [CONTINUITY, _reconnect_rephrase(owed.spoken_text)])
        h.reconnect.assert_awaited_once_with(owed.spoken_text)
        h.rephrase.assert_not_called()
        self.assertNotIn(FIXED_ROLE, h.session.spoken)
        # The first answer is measured against the question actually asked.
        self.assertEqual(h.latest_assistant[0], _reconnect_rephrase(owed.spoken_text))
        self.assertTrue(h.logged("phone_reconnect_seam", "continuity_armed"))
        self.assertTrue(h.logged("phone_q1_prefetch", "reconnect_rephrased"))
        seam = h.agent._m036_reconnect_seam
        self.assertFalse(seam["rejoin_open"])
        self.assertTrue(seam["q1_task"].done())
        self.assertEqual(sum(t == CONTINUITY for t in h.session.spoken), 1)

    async def test_baseline_profiles_keep_the_cold_role_line(self):
        for profile in BASELINE_PROFILES:
            with self.subTest(profile=profile):
                h, _ = await self._run(profile)
                owed = h.state.question_at(h.state.cursor)
                self.assertEqual(h.session.spoken, [FIXED_ROLE, owed.spoken_text])
                h.reconnect.assert_not_called()
                seam = h.agent._m036_reconnect_seam
                self.assertFalse(seam["leg"])
                self.assertIsNone(seam["q1_task"])
                # Flag-independent, inert: siblings (S07/S13) fail closed on it.
                self.assertTrue(seam["resumed_leg"])

    async def test_on_fresh_fail_open_and_refused_legs_are_baseline(self):
        for events in (["call.answered", "disclosure.delivered"], ["call.answered"], []):
            with self.subTest(events=events):
                h, _ = await self._run(ON, result=_resumed_result(events))
                owed = h.state.question_at(h.state.cursor)
                self.assertEqual(h.session.spoken, [FIXED_ROLE, owed.spoken_text])
                h.reconnect.assert_not_called()
                self.assertFalse(h.agent._m036_reconnect_seam["resumed_leg"])

    async def test_on_unexpected_say_error_on_continuity_line_cancels_the_rephrase(self):
        # Review nit: a non-marker RuntimeError re-raised out of the line must
        # not leave the owed-question rephrase task running.
        gate = asyncio.Event()

        async def never(_text, **_k):
            await gate.wait()
            return "unused"
        session = _PreloopSession(drop_playout=lambda t: t == CONTINUITY,
                                  error="unexpected tts failure")
        h = _ReconnectHarness(session, state=_state(), result=_resumed_result())
        h.reconnect = AsyncMock(side_effect=never)
        with patch.dict(os.environ, ON):
            with self.assertRaises(RuntimeError):
                await h.run()
        task = h.agent._m036_reconnect_seam["q1_task"]
        await asyncio.sleep(0)
        self.assertTrue(task.done())
        self.assertFalse(h.agent._m036_reconnect_seam["rejoin_open"])

    async def test_on_gate_already_spoke_the_role_line(self):
        result = _resumed_result()
        result.role_opening_spoken = True
        h, _ = await self._run(ON, result=result)
        self.assertNotIn(CONTINUITY, h.session.spoken)
        h.reconnect.assert_not_called()

    async def test_on_nothing_owed_follows_baseline_completion(self):
        h, _ = await self._run(ON, state=_state(exhausted=True))
        base, _ = await self._run(OFF, state=_state(exhausted=True))
        self.assertEqual(h.session.spoken, base.session.spoken)
        self.assertEqual(h.session.spoken[0], FIXED_ROLE)
        self.assertNotIn(CONTINUITY, h.session.spoken)
        self.assertEqual(h.terminal_reason, "completed")
        h.reconnect.assert_not_called()

    async def test_on_mid_plan_cursor_asks_only_that_key(self):
        state = phone.PhoneAssessmentState.parse(
            fixtures._plan_payload(cursor=1, completed=["k1"], role_title=ROLE))
        h, _ = await self._run(ON, state=state)
        self.assertEqual(h.session.spoken,
                         [CONTINUITY, _reconnect_rephrase(state.question_at(1).spoken_text)])
        h.reconnect.assert_awaited_once_with(state.question_at(1).spoken_text)

    async def test_on_roleless_state_still_reconnects(self):
        h, _ = await self._run(ON, state=_state(role_title=None))
        self.assertEqual(h.session.spoken[0], CONTINUITY)
        self.assertEqual(len(h.session.spoken), 2)

    async def test_on_rephrase_failure_speaks_the_verbatim_owed_question(self):
        session = _PreloopSession()
        h = _ReconnectHarness(session, state=_state(), result=_resumed_result())
        h.reconnect = AsyncMock(side_effect=RuntimeError("provider down"))
        with patch.dict(os.environ, ON):
            await h.run()
        owed = h.state.question_at(0)
        self.assertEqual(session.spoken, [CONTINUITY, owed.spoken_text])
        self.assertTrue(h.logged("phone_q1_prefetch", "reconnect_verbatim"))

    async def test_on_hangup_during_continuity_line_is_a_disconnect(self):
        gate = asyncio.Event()

        async def never(_text, **_k):
            await gate.wait()
            return "unused"
        session = _PreloopSession(drop_playout=lambda t: t == CONTINUITY)
        h = _ReconnectHarness(session, state=_state(), result=_resumed_result())
        h.reconnect = AsyncMock(side_effect=never)
        with patch.dict(os.environ, ON):
            out = await h.run()
        self.assertIs(out, h.result)
        self.assertEqual(session.spoken, [CONTINUITY])
        self.assertEqual(h.terminal_reason, "disconnect")
        task = h.agent._m036_reconnect_seam["q1_task"]
        await asyncio.sleep(0)
        self.assertTrue(task.done())
        self.assertTrue(h.logged("phone_say_after_close", "preloop_reconnect_continuity"))
        h.close_room.assert_not_awaited()

    async def test_on_close_before_preloop_never_arms(self):
        session = _PreloopSession()
        h = _ReconnectHarness(session, state=_state(), result=_resumed_result(),
                              close_preset=True)
        with patch.dict(os.environ, ON):
            await h.run()
        self.assertNotIn(CONTINUITY, session.spoken)
        h.reconnect.assert_not_called()


class _GatedSession(fixtures._InertSession):
    """The FIRST `say` (continuity or fixed role line) plays until released.

    Holding the first line whatever its text gives the baseline profiles the
    same during-line timing as ON.
    """

    def __init__(self):
        super().__init__()
        self.release = asyncio.Event()
        self.playing = asyncio.Event()

    def say(self, text, **kwargs):
        self.spoken.append(text)
        self.say_calls.append({"text": text, **kwargs})
        session = self

        class _Handle:
            interrupted = False

            async def wait_for_playout(self_inner):
                if first:
                    session.playing.set()
                    await session.release.wait()
        first = len(self.say_calls) == 1
        return _Handle()


class TestRejoinTurns(unittest.IsolatedAsyncioTestCase):
    """The real turn hook during and after the continuity line."""

    async def _start(self, profile, result=None):
        self._env = patch.dict(os.environ, profile)
        self._env.start()
        self.addCleanup(self._env.stop)

        class BaseAgent:
            def __init__(self, instructions=""):
                self.instructions = instructions

        agent = phone.phone_agent_class(BaseAgent)(
            "instructions", client=fixtures.FakeEventClient(),
            attempt_id=fixtures._ATTEMPT_ID, say=AsyncMock(), native_turns=True,
            turn_mode="toolless",
        )
        session = _GatedSession()
        state = fixtures._default_state(role_title=ROLE)
        client = fixtures.FakeEventClient()
        hooks = {
            "latest_assistant": [None], "latest_assistant_anchor": [None],
            "assistant_delivery_complete": asyncio.Event(),
            "close_event": asyncio.Event(),
        }
        self.spy = MagicMock(wraps=agent_mod._log)
        for target in (
            patch.object(agent_mod, "_log", self.spy),
            patch.object(phone, "phone_rephrase_reconnect_question",
                         AsyncMock(side_effect=_reconnect_rephrase)),
            patch.object(phone, "phone_rephrase_first_question",
                         AsyncMock(side_effect=lambda text, **_k: text)),
            patch.object(agent_mod, "_delete_livekit_room", new_callable=AsyncMock),
        ):
            target.start()
            self.addCleanup(target.stop)
        task = asyncio.ensure_future(agent_mod._run_native_phone_screening(
            session=session, agent=agent, events=client, state=state,
            attempt_id=fixtures._ATTEMPT_ID, session_id=fixtures._SESSION_ID,
            room_name=fixtures._PHONE_ROOM,
            result=result or _resumed_result(),
            latest_assistant=hooks["latest_assistant"],
            latest_assistant_anchor=hooks["latest_assistant_anchor"],
            latest_candidate_anchor=[None],
            candidate_end_requested=asyncio.Event(),
            reply_started=asyncio.Event(), speech_first_audio=asyncio.Event(),
            speech_sequence=[0], reply_handle=[None],
            assistant_delivery_complete=hooks["assistant_delivery_complete"],
            candidate_activity=asyncio.Event(), agent_listening=asyncio.Event(),
            agent_activity_changed=asyncio.Event(),
            close_event=hooks["close_event"], turn_mode="toolless",
            latency_state={},
        ))
        self.addAsyncCleanup(self._teardown, task)
        return agent, session, state, client, task

    async def _teardown(self, task):
        task.cancel()
        await asyncio.gather(task, return_exceptions=True)
        for _ in range(10):
            await asyncio.sleep(0)

    async def _turn(self, agent, text, started_s=None):
        metrics = {"started_speaking_at": started_s} if started_s is not None else None
        message = types.SimpleNamespace(text_content=text, metrics=metrics)
        try:
            await agent._on_user_turn(text, message, types.SimpleNamespace(items=[]))
        except sys.modules["livekit.agents"].StopResponse:
            return "stopped"
        return "routed"

    async def _wait(self, predicate):
        for _ in range(200):
            if predicate():
                return
            await asyncio.sleep(0)
        self.fail("condition never reached")

    def _drops(self, reason):
        return sum(
            1 for c in self.spy.info.call_args_list
            if c.kwargs.get("error_type") == "phone_turn_drop"
            and c.kwargs.get("error_category") == reason)

    async def test_on_rejoin_yes_is_swallowed_and_the_answer_binds_to_the_owed_key(self):
        agent, session, state, client, _task = await self._start(ON)
        await self._wait(lambda: session.playing.is_set())
        seq_before = agent._native_turn_seq[0]
        self.assertEqual(await self._turn(agent, "Yes, I can hear you."), "stopped")
        self.assertEqual(agent._native_turn_seq[0], seq_before)
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 1)
        self.assertIsNone(agent._advance_reply.get("exchange"))
        session.release.set()
        await self._wait(lambda: agent._native_preloop_done.is_set())
        owed = state.question_at(0)
        self.assertEqual(session.spoken, [CONTINUITY, _reconnect_rephrase(owed.spoken_text)])
        self.assertEqual(await self._turn(agent, ANSWER), "routed")
        exchange = agent._advance_reply["exchange"]
        self.assertEqual(exchange["question"].key, owed.key)
        self.assertEqual(exchange["expected_index"], 0)
        self.assertNotIn("I can hear you", exchange["candidate"])
        self.assertIn("five years", exchange["candidate"])
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 1)
        # Nothing of the rejoin reached the transcript writer or a boundary.
        self.assertFalse(any("I can hear you" in str(c) for c in client.calls))

    async def test_on_late_final_of_pre_question_ack_is_swallowed(self):
        agent, session, _state_, _client, _task = await self._start(ON)
        await self._wait(lambda: session.playing.is_set())
        started = agent_mod.time.time() - 0.5  # VAD start before the question
        session.release.set()
        await self._wait(lambda: agent._native_preloop_done.is_set())
        self.assertFalse(agent._m036_reconnect_seam["rejoin_open"])
        # Not a filler: no baseline suppressor can cover for the S16 drop.
        self.assertEqual(
            await self._turn(agent, "Yes, I can hear you.", started_s=started), "stopped")
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 1)
        self.assertIsNone(agent._advance_reply.get("exchange"))

    async def test_on_late_ack_that_cut_the_question_gets_it_spoken_again_once(self):
        # Bundle review B (major): on 1.6.4 the SDK interrupts the playing
        # question BEFORE the turn hook runs. A swallowed late ack must not
        # leave half a question and dead air: the exact cut handle is spoken
        # once more, the ack itself is still never an answer.
        agent, session, state, _client, _task = await self._start(ON)
        await self._wait(lambda: session.playing.is_set())
        started = agent_mod.time.time() - 0.5  # VAD start before the question
        session.release.set()
        await self._wait(lambda: agent._native_preloop_done.is_set())
        seam = agent._m036_reconnect_seam
        q1_text = _reconnect_rephrase(state.question_at(0).spoken_text)
        self.assertEqual(seam.get("q1_text"), q1_text)
        seam["q1_speech"].interrupted = True  # current_speech.interrupt()
        self.assertEqual(
            await self._turn(agent, "Yes, I can hear you.", started_s=started), "stopped")
        await self._wait(lambda: session.spoken.count(q1_text) == 2)
        self.assertEqual(session.spoken, [CONTINUITY, q1_text, q1_text])
        self.assertIsNone(agent._advance_reply.get("exchange"))
        # Once per leg: a second cut ack does not re-speak again.
        seam["q1_speech"].interrupted = True
        self.assertEqual(
            await self._turn(agent, "Yes.", started_s=started), "stopped")
        for _ in range(20):
            await asyncio.sleep(0)
        self.assertEqual(session.spoken.count(q1_text), 2)

    async def test_on_late_ack_with_the_question_intact_speaks_nothing_more(self):
        agent, session, state, _client, _task = await self._start(ON)
        await self._wait(lambda: session.playing.is_set())
        started = agent_mod.time.time() - 0.5
        session.release.set()
        await self._wait(lambda: agent._native_preloop_done.is_set())
        self.assertEqual(
            await self._turn(agent, "Yes, I can hear you.", started_s=started), "stopped")
        for _ in range(20):
            await asyncio.sleep(0)
        self.assertEqual(len(session.spoken), 2)

    async def test_on_can_you_hear_me_then_yes_then_the_answer_binds_once(self):
        agent, session, state, _client, _task = await self._start(ON)
        await self._wait(lambda: session.playing.is_set())
        self.assertEqual(await self._turn(agent, "Hello, can you hear me?"), "stopped")
        self.assertEqual(await self._turn(agent, "Yes"), "stopped")
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 2)
        self.assertFalse(agent._m036_reconnect_seam["disarmed"])
        self.assertIsNone(agent._advance_reply.get("exchange"))
        session.release.set()
        await self._wait(lambda: agent._native_preloop_done.is_set())
        owed = state.question_at(0)
        self.assertEqual(session.spoken, [CONTINUITY, _reconnect_rephrase(owed.spoken_text)])
        self.assertEqual(await self._turn(agent, ANSWER), "routed")
        exchange = agent._advance_reply["exchange"]
        self.assertEqual(exchange["question"].key, owed.key)
        self.assertEqual(exchange["expected_index"], 0)
        self.assertNotIn("hear me", exchange["candidate"])
        self.assertIn("five years", exchange["candidate"])
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 2)

    def _route_trace(self):
        """Fixed routing categories logged so far, S16's own markers excluded."""
        return [
            (c.kwargs.get("error_type"), c.kwargs.get("error_category"))
            for c in self.spy.info.call_args_list + self.spy.warn.call_args_list
            if c.kwargs.get("error_type") not in (None, "phone_reconnect_seam")
        ]

    async def _busy_during_line(self, profile):
        agent, session, _state_, _client, task = await self._start(profile)
        await self._wait(lambda: session.playing.is_set())
        before = len(self._route_trace())
        outcome = await self._turn(agent, "I'm busy right now, can you call me later?")
        trace = self._route_trace()[before:]
        exchange = agent._advance_reply.get("exchange")
        seam = agent._m036_reconnect_seam
        session.release.set()
        await self._teardown(task)
        self._env.stop()
        return outcome, trace, exchange is None, seam

    async def test_on_busy_on_rejoin_takes_the_same_route_as_off(self):
        on_outcome, on_trace, on_no_exchange, seam = await self._busy_during_line(ON)
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 0)
        self.assertTrue(seam["disarmed"])
        off_outcome, off_trace, off_no_exchange, off_seam = await self._busy_during_line(OFF)
        self.assertFalse(off_seam["leg"])
        # S16 does not swallow or reroute it: same outcome, categories, state.
        self.assertEqual(on_outcome, off_outcome)
        self.assertEqual(on_trace, off_trace)
        self.assertEqual(on_no_exchange, off_no_exchange)

    async def test_on_busy_then_yes_is_never_swallowed(self):
        agent, session, _state_, _client, _task = await self._start(ON)
        await self._wait(lambda: session.playing.is_set())
        await self._turn(agent, "I'm busy right now, can you call me later?")
        self.assertTrue(agent._m036_reconnect_seam["disarmed"])
        # A later "Yes" may confirm what they started: never swallowed now.
        await self._turn(agent, "Yes")
        self.assertEqual(self._drops("reconnect_rejoin_ack"), 0)

    async def test_baseline_profiles_never_swallow(self):
        for profile in (OFF, MASTER_OFF, CHILD_OFF):
            with self.subTest(profile=profile):
                agent, session, _s, _c, task = await self._start(profile)
                # The fixed role line is HELD: the ack lands during it, as ON.
                await self._wait(lambda: session.playing.is_set())
                self.assertEqual(session.spoken, [FIXED_ROLE])
                await self._turn(agent, "Yes, I can hear you.")
                self.assertEqual(self._drops("reconnect_rejoin_ack"), 0)
                self.assertFalse(agent._m036_reconnect_seam["leg"])
                session.release.set()
                await self._teardown(task)
                self._env.stop()


if __name__ == "__main__":
    unittest.main()
