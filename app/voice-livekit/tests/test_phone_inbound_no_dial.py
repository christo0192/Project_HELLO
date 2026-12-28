"""M065: a caller who opted out is never offered, promised or booked a call.

After consent, through the REAL native coordinator: each place that asks
"Would you prefer I call you back at a better time?" is driven by itself.
"""

from __future__ import annotations

import functools
import logging
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from tests import test_m036_interest_check as ic
from tests import test_phone_gate_judge_wiring as jw

import agent as agent_mod  # noqa: E402
import phone  # noqa: E402
import phone_inbound as inbound  # noqa: E402

LATER = "I'm busy right now, can you call me tomorrow?"
OFFER = phone.PHONE_REVOCATION_BUSY_CONFIRM_TEXT
END = inbound.BUSY_NO_DIAL_TEXT


class AfterConsent(ic._Interest):
    def opening(self, no_dial):
        real = agent_mod._run_native_phone_screening
        value = None if no_dial is None else inbound.InboundOpening(no_dial=no_dial, role_title="Sales")
        patcher = patch.object(
            agent_mod, "_run_native_phone_screening", functools.partial(real, inbound_opening=value))
        patcher.start()
        self.addCleanup(patcher.stop)

    async def finish(self, c):
        await self._deliver_and_finish(c)
        self.assertIn("callback.deferred_in_call", c.client.event_types)
        self.assertNotIn("assessment.aborted", c.client.event_types)

    async def test_the_interest_check(self):
        for no_dial, said, other in ((True, END, OFFER), (False, OFFER, END), (None, OFFER, END)):
            with self.subTest(no_dial=no_dial):
                self.opening(no_dial)
                c, _, _ = await self.coordinator({LATER: jw._busy("can you call me tomorrow")})
                injected, _ = await self._turn(c, LATER)
                self.assertIn(said, injected)
                self.assertNotIn(other, injected)
                await (self.finish(c) if no_dial else self._hang_up(c))

    async def test_the_window_over_the_first_question(self):
        for no_dial, said, other in ((True, END, OFFER), (False, OFFER, END), (None, OFFER, END)):
            with self.subTest(no_dial=no_dial):
                self.opening(no_dial)
                window, _, _ = jw._window({LATER: jw._busy("can you call me tomorrow")})
                c = await jw._coordinator(window)
                injected, _ = await self._turn(c, LATER)
                self.assertIn(said, injected)
                self.assertNotIn(other, injected)
                await (self.finish(c) if no_dial else self._hang_up(c))

    async def test_a_reply_heard_before_the_first_question(self):
        for no_dial, said in ((True, END), (False, OFFER), (None, OFFER)):
            with self.subTest(no_dial=no_dial):
                self.opening(no_dial)
                window, _, _ = jw._window({LATER: jw._busy("can you call me tomorrow")})
                window.on_final(LATER)
                c = await jw._coordinator(window)
                self.assertEqual(c.session.spoken, [said])
                if no_dial:
                    await self._await_task(c)
                    self.assertIn("callback.deferred_in_call", c.client.event_types)
                    self.assertEqual(c.session.spoken, [END])
                else:
                    await self._hang_up(c)

    async def test_the_plain_call_back_request(self):
        """No judge: the route that reads "call me later" itself."""
        self.opening(True)
        window, _, _ = jw._window({}, arm=False)
        c = await jw._coordinator(window)
        injected, _ = await self._turn(c, "Can you call me back later?")
        self.assertIn(END, injected)
        await self.finish(c)


class StopDuringTheScreening(ic._Interest):
    """"Quit calling me" after consent ends on the do-not-call list too."""

    STOPS = ("Quit calling me.", "Please don't call me.", "No more calls please.", "Lose my number.",
             "Stop calling me.", "Yes but please don't call me again.")

    def test_the_reading(self):
        for text in self.STOPS:
            self.assertEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT, text)
        # As good an answer to "what do you do when a customer says no?": asked.
        self.assertEqual(phone.classify_inbound_midcall_withdrawal("Stop calling."), phone.MIDCALL_UNSURE)
        for text in ("The customer said, lose my number.", "They told me quit calling us"):
            self.assertNotEqual(phone.classify_inbound_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT, text)
        for text in ("Don't call me today.",
                     "I would never stop calling a lead", "I'm not interested.", "Yes, that works.",
                     "I quit calling centre work and moved to sales in a bigger company last year"):
            self.assertEqual(phone.classify_inbound_midcall_withdrawal(text),
                             phone.classify_midcall_withdrawal(text), text)

    async def test_through_the_screening(self):
        for opening in (inbound.InboundOpening(), None):  # both directions hear them
            for text in ("Quit calling me.", "Lose my number."):
                with self.subTest(text=text, inbound=opening is not None):
                    real = agent_mod._run_native_phone_screening
                    with patch.object(agent_mod, "_run_native_phone_screening",
                                      functools.partial(real, inbound_opening=opening)):
                        window, _, _ = jw._window({}, arm=False)
                        c = await jw._coordinator(window)
                    injected, _ = await self._turn(c, text)
                    self.assertIn(phone.PHONE_OPT_OUT_TEXT, injected)
                    await self._deliver_and_finish(c)
                    self.assertIn("candidate.opt_out", c.client.event_types)


class RefusedBooking(unittest.IsolatedAsyncioTestCase):
    """The person may come onto the list during the call: a confirm the server
    refuses promises nothing on a call they made."""

    async def end(self, opening, confirm):
        class Client:
            async def propose_callback(self, *_a, **_k):
                return phone.PhoneApiOutcome(ok=True, status="proposal_valid"), None

            async def confirm_callback(self, *_a, **_k):
                if isinstance(confirm, Exception):
                    raise confirm
                return confirm
        flow = phone.CallbackFlowState(inbound=opening)
        now = datetime(2026, 12, 28, 6, 30, tzinfo=timezone.utc)
        decision = None
        for text in ("Can you call me later?", "Tomorrow at 3 pm", "Yes"):
            decision = await phone.run_callback_turn(flow, Client(), "a1", text, now=now)
            if decision.terminal:
                break
        return decision

    async def test_the_words(self):
        for confirm in (phone.PhoneApiOutcome(ok=False, status="suppressed"),
                        phone.PhoneApiOutcome(ok=False, status="engagement_terminal"), RuntimeError("down")):
            decision = await self.end(inbound.InboundOpening(), confirm)
            self.assertEqual((decision.spoken, decision.terminal_reason), (END, phone.HALT_CALLBACK_RECOVERY))
            decision = await self.end(None, confirm)
            self.assertEqual(decision.spoken, phone.PHONE_CALLBACK_DEFERRAL_TEXT)  # outbound: as before


class SdkLog(unittest.TestCase):
    """livekit-agents logs the participant's identity when a caller leaves."""

    def through(self, msg="closing agent session due to participant disconnect", **extra):
        record = logging.LogRecord("livekit.agents", logging.INFO, "x", 1, msg, (), None)
        record.__dict__.update(extra)
        self.assertTrue(agent_mod._LIVEKIT_TRANSCRIPT_FILTER.filter(record))
        return record

    def test_a_callers_number_never_reaches_a_handler(self):
        for identity in ("sip_+910000000000", "sip_910000000000", "+910000000000", "0000000000"):
            for key in ("participant", "identity", "participant_identity"):
                self.assertEqual(getattr(self.through(**{key: identity}), key), "[caller]")
            self.assertNotRegex(self.through(f"participant {identity} left").getMessage(), r"\d{6}")

    def test_our_own_names_stay(self):
        for identity in ("phone-3f1c9d40-6f5a-4d2b-9a1e-123456789012", "agent-AJ_x7Kp2mQ9", "candidate"):
            self.assertEqual(self.through(participant=identity).participant, identity)

    def test_the_filter_sits_on_the_logger_the_sdk_uses(self):
        self.assertIn(agent_mod._LIVEKIT_TRANSCRIPT_FILTER, logging.getLogger("livekit.agents").filters)


if __name__ == "__main__":
    unittest.main()
