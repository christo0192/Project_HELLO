"""M036 S08 (lane I): the carrier guard never refuses willing human consent.

Real-model evidence. The provider replay of the 115 past calls with the bundle
ON showed 3 willing candidates who never reached screening. For 70e01100 the
worker's own judge requests were captured (the simulator, request capture)
and replayed against the real judge (DeepSeek deepseek-v4-flash, temperature
0): the consent request ("Yes" to the identity line, then "Please" to "Is it
okay to continue?") is granted with today's prompt and judged ``unclear``
with the first S08 cut's carrier-aware prompt, on the SAME request data. The
call was deferred; screening never started.

The fix, with PHONE_CARRIER_CALLBACK_GUARD on (and the master on):

* the judge request is byte-identical to today's at every phase (same
  system prompt, same ``PROMPT_VERSION``, same DATA), so the human consent
  judgment is exactly today's;
* the carrier veto is a separate, deterministic judgment of the words: it
  can only take a callback (`carrier_guard_failure`, read with
  `agent._carrier_callback_shaped`) or a grant (`carrier_grant_failure`, read
  with the NARROWER `agent._carrier_grant_shaped`: recording-system wording
  only) away before a person was confirmed, never add one. The grant veto is
  never armed once the identity reply was judged ``identity_confirmed``.

The fake judge below answers with the real model's recorded answers, keyed by
the prompt bytes it is sent: today's bytes get the answer today's prompt got,
any other bytes get the answer the first S08 prompt got. Texts are short
generic phrases. No network.
"""
from __future__ import annotations

import hashlib
import json
import json as _json
import os
import types
import unittest
from unittest import mock

from tests import gate_replay as gr  # installs the SDK stub first
from tests.test_phone_gate_judge_wiring import _fixture

import agent as agent_mod  # noqa: E402
import gate_judge  # noqa: E402
import phone  # noqa: E402

FLAG = "PHONE_CARRIER_CALLBACK_GUARD"
MASTER = "PHONE_M036_BUNDLE"
ON = {MASTER: "on", FLAG: "on"}
OFF_STATES = (
    {},
    {MASTER: "off", FLAG: "on"},
    {FLAG: "on"},
    {MASTER: "on", FLAG: "off"},
    {MASTER: "on"},
    {MASTER: "on", FLAG: "true"},
    {MASTER: "yes", FLAG: "on"},
)

#: Today's judge prompt (bundle base dbb2db08), pinned by content hash. The
#: recorded gate bank (`tests/test_phone_gate_bank`) pins the same version.
TODAY_SYSTEM_SHA256 = "5fe6a31dda23a3b38b43bd815d2a5902f8a31d6acb858ec7cd5a2a8851768b3e"
TODAY_PROMPT_VERSION = "8469fdb2bbbd"


def _clean_env():
    patcher = mock.patch.dict(os.environ, {}, clear=False)
    patcher.start()
    for key in (MASTER, FLAG):
        os.environ.pop(key, None)
    return patcher


class _Base(unittest.TestCase):
    def setUp(self):
        self._p = _clean_env()
        self.addCleanup(self._p.stop)


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _utt(idx, text, tag=gate_judge.TAG_POST_QUESTION):
    return gate_judge.GateUtterance(
        idx=idx, text=text, final_arrival_ms=10_000 + 1000 * idx,
        segment_start_ms=9_000 + 1000 * idx, segment_end_ms=9_800 + 1000 * idx,
        segment_speech_ms=800, tag=tag)


def _request(phase, utterances, *, guard):
    return gate_judge.GateJudgeRequest(
        phase=phase, bot_line="Is it okay to continue?", utterances=tuple(utterances),
        first_name="Neha", now_ist=None, recording_anchor_ms=5_000,
        carrier_guard=guard)


# ── request shape: ON is byte-identical to OFF ───────────────────────────


#: Windows taken from the shapes the worker sent in the replay (generic words).
_WINDOWS = (
    (gate_judge.PHASE_IDENTITY, (("post_question", "Yes"),)),
    (gate_judge.PHASE_CONSENT, (("pre_question", "Yes"), ("post_question", "Please"))),
    (gate_judge.PHASE_CONSENT_RETRY, (("pre_question", "Yes"), ("pre_question", "Please"),
                                      ("post_question", "Please"))),
    (gate_judge.PHASE_CONSENT, (("pre_question", "Yes"),
                                ("post_question", "Okay, sure, yeah, you can."),
                                ("post_question", "How long will it take?"))),
    (gate_judge.PHASE_CONSENT_RETRY, (("post_question", "I'm sorry, this person is not available."),)),
    (gate_judge.PHASE_CALLBACK_TIME, (("post_question", "tomorrow evening"),)),
    (gate_judge.PHASE_POST_CONSENT, (("post_question", "I have five years in sales"),)),
    (gate_judge.PHASE_QNA_CLOSE, (("post_question", "No, that's all"),)),
)


class RequestShape(_Base):
    def _pairs(self):
        for phase, window in _WINDOWS:
            utts = [_utt(i, text, tag) for i, (tag, text) in enumerate(window)]
            yield phase, utts

    def test_today_prompt_is_pinned(self):
        self.assertEqual(_sha(gate_judge._JUDGE_SYSTEM_PROMPT), TODAY_SYSTEM_SHA256)
        self.assertEqual(gate_judge.PROMPT_VERSION, TODAY_PROMPT_VERSION)

    def test_flag_off_body_is_todays_bytes_at_every_phase(self):
        for phase, utts in self._pairs():
            body = gate_judge.build_judge_body(_request(phase, utts, guard=False), "m")
            self.assertEqual(_sha(body["messages"][0]["content"]), TODAY_SYSTEM_SHA256, phase)
            self.assertEqual(gate_judge.prompt_version_for(_request(phase, utts, guard=False)),
                             TODAY_PROMPT_VERSION)

    def test_flag_on_body_is_byte_identical_to_flag_off_at_every_phase(self):
        # Lane I: the first S08 cut sent a carrier-aware copy of the prompt at
        # identity / consent / consent_retry; the real judge refused willing
        # consent with it. ON must send exactly what OFF sends.
        for phase, utts in self._pairs():
            off = gate_judge.build_judge_body(_request(phase, utts, guard=False), "m")
            on = gate_judge.build_judge_body(_request(phase, utts, guard=True), "m")
            self.assertEqual(json.dumps(on, sort_keys=True), json.dumps(off, sort_keys=True), phase)
            self.assertEqual(gate_judge.prompt_version_for(_request(phase, utts, guard=True)),
                             TODAY_PROMPT_VERSION, phase)

    def test_decision_log_schema_carries_todays_version_when_on(self):
        decision = gate_judge.GateDecision(intent="unclear", source="llm")
        sink = []
        gate_judge.log_decision(
            decision, phase="consent", log=lambda **f: sink.append(f),
            prompt_version=gate_judge.prompt_version_for(
                _request(gate_judge.PHASE_CONSENT, (), guard=True)))
        self.assertIn(f"pv:{TODAY_PROMPT_VERSION}_", sink[0]["schema"])


# ── the veto logic on recorded judge outputs ──────────────────────────────


class _OneShotTransport:
    def __init__(self, content):
        self.content, self.bodies = content, []

    async def request(self, *, method, url, json=None, headers=None, timeout=None):  # noqa: A002
        self.bodies.append(json)
        return types.SimpleNamespace(
            status_code=200, json=lambda: {"choices": [{"message": {"content": self.content}}]})


#: Real judge answers recorded in the lane I replay (today's prompt).
REC_GRANT_PLEASE = '{"intent":"consent_granted","evidence":"Please","confidence":0.6}'
REC_GRANT_OKAY = '{"intent":"consent_granted","evidence":"Okay","confidence":0.9}'
REC_UNCLEAR = '{"intent":"unclear","evidence":"","confidence":0.8}'
REC_UNCLEAR_HELLO = '{"intent":"unclear","evidence":"Hello","confidence":0.85}'
REC_GRANT_OKAY_085 = '{"intent":"consent_granted","evidence":"Okay","confidence":0.85}'
REC_UNCLEAR_OKAY = '{"intent":"unclear","evidence":"Okay","confidence":0.75}'
REC_GRANT_SURE = '{"intent":"consent_granted","evidence":"Okay, sure, yeah, you can","confidence":0.95}'
REC_QUESTION_HOW_LONG = ('{"intent":"question","evidence":"How long will it take?",'
                         '"confidence":0.9,"question":"how_long"}')
REC_BUSY_CARRIER = ('{"intent":"not_now_busy","evidence":"I\'m sorry, this person is not available",'
                    '"confidence":0.9,"callback":{"day_text":"","time_text":"","resolved_ist":null}}')


def _armed():
    """The predicates `_GateJudgeWiring` passes with S08 on, before a person."""
    return {"carrier_shape": agent_mod._carrier_callback_shaped,
            "carrier_grant_shape": agent_mod._carrier_grant_shaped}


class RecordedVeto(_Base, unittest.IsolatedAsyncioTestCase):
    async def _judge(self, phase, window, raw, *, guard=True, carrier=True):
        transport = _OneShotTransport(raw)
        utts = [_utt(i, text, tag) for i, (tag, text) in enumerate(window)]
        decision = await gate_judge.judge_gate(
            _request(phase, utts, guard=guard), timeout_sec=1.0, config=gr.JUDGE_CONFIG,
            transport=transport, breaker=gr.replay_breaker(), log=lambda **f: None,
            min_speech_ms=0, voicemail_shape=agent_mod._voicemail_shaped,
            **(_armed() if carrier else {}))
        return decision, transport

    async def test_a_human_grant_is_granted_with_the_guard_on(self):
        for phase, window, raw in (
                (gate_judge.PHASE_CONSENT, (("pre_question", "Yes"), ("post_question", "Please")),
                 REC_GRANT_PLEASE),
                (gate_judge.PHASE_CONSENT_RETRY,
                 (("pre_question", "Yes, speaking."), ("pre_question", "Hello"),
                  ("post_question", "Okay")), REC_GRANT_OKAY)):
            for guard, carrier in ((False, False), (True, True)):
                decision, transport = await self._judge(phase, window, raw, guard=guard,
                                                        carrier=carrier)
                self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED, (phase, guard))
                self.assertIsNone(decision.guard_rejected_reason)
                self.assertEqual(_sha(transport.bodies[0]["messages"][0]["content"]),
                                 TODAY_SYSTEM_SHA256)

    async def test_busy_on_carrier_words_is_still_vetoed(self):
        decision, _ = await self._judge(
            gate_judge.PHASE_CONSENT_RETRY,
            (("post_question", "I'm sorry, this person is not available."),), REC_BUSY_CARRIER)
        self.assertEqual(decision.intent, gate_judge.INTENT_UNCLEAR)
        self.assertEqual(decision.guard_rejected_reason, gate_judge.GUARD_CARRIER_CALLBACK_VETO)

    async def test_a_grant_resting_on_carrier_words_is_vetoed_only_when_on(self):
        raw = ('{"intent":"consent_granted","evidence":"please leave a message after the tone",'
               '"confidence":0.7}')
        window = (("post_question", "Please leave a message after the tone."),)
        decision, _ = await self._judge(gate_judge.PHASE_CONSENT, window, raw)
        self.assertEqual(decision.intent, gate_judge.INTENT_UNCLEAR)
        self.assertEqual(decision.guard_rejected_reason, gate_judge.GUARD_CARRIER_GRANT_VETO)
        # OFF (no predicate): today's behaviour, untouched.
        decision, _ = await self._judge(gate_judge.PHASE_CONSENT, window, raw,
                                        guard=False, carrier=False)
        self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED)

    async def test_the_grant_veto_reads_only_the_grants_own_words(self):
        # Carrier words elsewhere in the window never take a person's yes away.
        window = (("pre_question", "The number you are calling is not reachable."),
                  ("post_question", "Yes, go ahead."))
        raw = '{"intent":"consent_granted","evidence":"Yes, go ahead","confidence":0.95}'
        decision, _ = await self._judge(gate_judge.PHASE_CONSENT, window, raw)
        self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED)
        self.assertIsNone(decision.guard_rejected_reason)

    async def test_a_person_marker_keeps_a_grant(self):
        window = (("post_question", "Hello? Who is this?"),
                  ("post_question", "Please leave a message after the tone."))
        raw = ('{"intent":"consent_granted","evidence":"Please leave a message after the tone",'
               '"confidence":0.7}')
        decision, _ = await self._judge(gate_judge.PHASE_CONSENT, window, raw)
        self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED)

    async def test_the_grant_veto_is_pre_human_phases_only(self):
        raw = ('{"intent":"consent_granted","evidence":"please leave a message after the tone",'
               '"confidence":0.7}')
        window = (("post_question", "Please leave a message after the tone."),)
        decision, _ = await self._judge(gate_judge.PHASE_CALLBACK_TIME, window, raw)
        self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED)

    def test_carrier_grant_failure_unit(self):
        shape = agent_mod._carrier_grant_shaped
        carrier = _utt(0, "Your call has been forwarded to an automated voice messaging system.")
        human = _utt(0, "Yes please go ahead")
        self.assertEqual(gate_judge.carrier_grant_failure(
            carrier, (carrier,), phase=gate_judge.PHASE_CONSENT, carrier_shape=shape),
            gate_judge.GUARD_CARRIER_GRANT_VETO)
        self.assertIsNone(gate_judge.carrier_grant_failure(
            human, (human,), phase=gate_judge.PHASE_CONSENT, carrier_shape=shape))
        self.assertIsNone(gate_judge.carrier_grant_failure(
            carrier, (carrier,), phase=gate_judge.PHASE_CONSENT, carrier_shape=None))
        self.assertIsNone(gate_judge.carrier_grant_failure(
            None, (carrier,), phase=gate_judge.PHASE_CONSENT, carrier_shape=shape))

        def boom(*_a):
            raise RuntimeError("x")
        self.assertIsNone(gate_judge.carrier_grant_failure(
            carrier, (carrier,), phase=gate_judge.PHASE_CONSENT, carrier_shape=boom))


# ── the three calls' gate sequences on the recorded real judge ───────────


class _RecordedJudge(gr.ReplayJudgeTransport):
    """Answers with the real judge's recorded answer for the prompt bytes sent.

    Each recorded response is ``(today_raw, s08_raw, latency_ms)``: today's
    prompt bytes get ``today_raw``; any other prompt (the first S08 cut's
    carrier-aware copy) gets ``s08_raw``.
    """

    systems: list[str] = []

    def __init__(self, rt, responses):
        super().__init__(rt, {p: [(_json.dumps([a, b]), ms) for a, b, ms in items]
                              for p, items in responses.items()})

    async def request(self, *, method, url, json=None, headers=None, timeout=None):  # noqa: A002
        system = json["messages"][0]["content"]
        _RecordedJudge.systems.append(_sha(system))
        response = await super().request(method=method, url=url, json=json,
                                         headers=headers, timeout=timeout)
        today_raw, s08_raw = _json.loads(response._content)
        response._content = today_raw if _sha(system) == TODAY_SYSTEM_SHA256 else s08_raw
        return response


def _run(fixture, responses, env):
    _RecordedJudge.systems = []
    with mock.patch.dict(os.environ, env, clear=False), \
            mock.patch.object(gr, "ReplayJudgeTransport", _RecordedJudge):
        result = gr.replay(fixture, driver=gr.drive_with_judge(mode="llm", responses=responses))
    return result, list(_RecordedJudge.systems)


def _trace(result, systems):
    return {
        "decision": result.decision,
        "identity_verdict": result.identity_verdict,
        "spoken": [(line.kind, line.text) for line in result.spoken],
        "consumed": list(result.consumed),
        "logs": [(r.error_type, r.error_category, r.fields.get("rejection_reason"),
                  r.fields.get("schema"), r.fields.get("phase")) for r in result.logs],
        "judge_calls": [(p, {k: v for k, v in payload.items() if k != "now_ist"})
                        for p, _t, payload in result.judge_transport.calls],
        "systems": systems,
    }


_ID = (0, 900, 2500)
_IDENTITY_YES = '{"intent":"identity_confirmed","evidence":"Yes","confidence":0.95}'


class ThreeCalls(_Base):
    """The gate sequences of 70e01100, f4ffc7cd and b989deab (generic words)."""

    def assert_on_equals_today(self, fixture, responses):
        base = _trace(*_run(fixture, responses, {}))
        for state in OFF_STATES[1:]:
            self.assertEqual(_trace(*_run(fixture, responses, state)), base, state)
        on = _trace(*_run(fixture, responses, ON))
        self.assertEqual(on, base)
        self.assertEqual(set(on["systems"]), {TODAY_SYSTEM_SHA256})
        return base

    def test_70e01100_yes_then_please_reaches_screening_when_on(self):
        fixture = _fixture("lane_i_70e0", identity=_ID, speech=(
            (2700, 3100, 3600, 3700, "Yes"),
            (12000, 12500, 13000, 13100, "Please"),
        ))
        responses = {
            "identity": [(_IDENTITY_YES, _IDENTITY_YES, 600)],
            # Real answers to the SAME captured consent request: today's prompt
            # granted it, the first S08 prompt judged it unclear.
            "consent": [(REC_GRANT_PLEASE, REC_UNCLEAR, 700)],
        }
        base = self.assert_on_equals_today(fixture, responses)
        self.assertEqual(base["decision"], phone.CLASSIFY_HUMAN)
        self.assertNotIn("reask", [k for k, _t in base["spoken"]])

    def test_f4ffc7cd_hello_then_okay_on_the_retry_reaches_screening_when_on(self):
        fixture = _fixture("lane_i_f4ff", identity=_ID, speech=(
            (2700, 3600, 3900, 4000, "Yes, speaking."),
            (12000, 12400, 12900, 13000, "Hello"),
            (24000, 24400, 24900, 25000, "Okay"),
        ))
        responses = {
            "identity": [(_IDENTITY_YES, _IDENTITY_YES, 600)],
            "consent": [(REC_UNCLEAR_HELLO, REC_UNCLEAR_HELLO, 700)],
            # The exact replayed retry request (fingerprint-proven): today's
            # prompt granted "Okay" 5 of 5; the first S08 prompt 1 of 5.
            "consent_retry": [(REC_GRANT_OKAY_085, REC_UNCLEAR_OKAY, 700)],
        }
        base = self.assert_on_equals_today(fixture, responses)
        self.assertEqual(base["decision"], phone.CLASSIFY_HUMAN)
        self.assertEqual([k for k, _t in base["spoken"]].count("reask"), 1)

    def test_b989deab_consent_then_a_question_is_handled_as_today_when_on(self):
        # "Okay, sure, yeah, you can." is judged a grant while "How long will
        # it take?" is still being spoken; the fuller window is re-judged. On
        # the exact replayed re-judge request BOTH prompts answered question
        # (5 of 5 each): not an S08 effect. The gate answers and re-asks, as
        # today's bot does; ON must do exactly the same.
        fixture = _fixture("lane_i_b989", identity=_ID, speech=(
            (2700, 3100, 3600, 3700, "Yes"),
            (12000, 13600, 13900, 14000, "Okay, sure, yeah, you can."),
            (14200, 15400, 15700, 15800, "How long will it take?"),
        ))
        responses = {
            "identity": [(_IDENTITY_YES, _IDENTITY_YES, 600)],
            "consent": [(REC_GRANT_SURE, REC_GRANT_SURE, 700),
                        (REC_QUESTION_HOW_LONG, REC_QUESTION_HOW_LONG, 700)],
        }
        base = self.assert_on_equals_today(fixture, responses)
        self.assertEqual(len([c for c in base["judge_calls"] if c[0] == "consent"]), 2,
                         "the fuller window is re-judged once")
        decisions = [category for kind, category, *_rest in base["logs"]
                     if kind == "phone_gate_decision"]
        self.assertIn("llm.question", decisions)


# â”€â”€ review MUST-FIX 1: the grant veto reads recording-system wording only â”€â”€


#: Willing people whose words echo a carrier's (the lane I review). The
#: recorded answers are the real judge's, today's prompt (2 of 2 each).
_ECHO_GRANTS = (
    (gate_judge.PHASE_CONSENT, "Yes, the person you are calling is speaking, go ahead.",
     '{"intent":"consent_granted","evidence":"Yes, the person you are calling is speaking, '
     'go ahead.","confidence":0.95}'),
    (gate_judge.PHASE_CONSENT, "Haan, aap jis number pe call kar rahe ho wahi hai, boliye.",
     '{"intent":"consent_granted","evidence":"Haan, aap jis number pe call kar rahe ho wahi '
     'hai, boliye","confidence":0.85}'),
    (gate_judge.PHASE_CONSENT, "Okay go ahead. This number is not reachable on WhatsApp though.",
     '{"intent":"consent_granted","evidence":"Okay go ahead","confidence":0.85}'),
    (gate_judge.PHASE_CONSENT, "Okay, the number you have dialled is mine, continue.",
     '{"intent":"consent_granted","evidence":"Okay, the number you have dialled is mine, '
     'continue.","confidence":0.9}'),
    (gate_judge.PHASE_CONSENT_RETRY,
     "Yes, the number you are trying to reach, it's this one. Go ahead.",
     '{"intent":"consent_granted","evidence":"Go ahead","confidence":0.9}'),
)

#: Recording-system wording: a grant resting on these words is a machine.
_RECORDING_LINES = (
    "Please leave a message after the tone.",
    "Please leave your message after the beep.",
    "Your call has been forwarded to an automated voice messaging system.",
    "Your call is being diverted. Kindly leave a message.",
    "When you have finished recording, you may hang up.",
    "Record your message at the tone.",
    "Hi, you have reached the voicemail of Rahul. Please leave a message.",
)

#: Carrier STATUS wording a person can echo: the callback veto reads it, the
#: grant veto does not (today's judge granted none of the 40 carrier items).
_STATUS_LINES = (
    "The number you are calling is not reachable.",
    "The person you are calling is not available.",
    "Aap jis number par call kar rahe hain wo abhi vyast hai.",
    "This number is switched off.",
    "The number you have dialled is not reachable.",
)


class GrantVetoIsRecordingWordsOnly(_Base, unittest.IsolatedAsyncioTestCase):
    async def _gate(self, phase, window, raw, kwargs):
        transport = _OneShotTransport(raw)
        utts = [_utt(i, text, tag) for i, (tag, text) in enumerate(window)]
        return await gate_judge.judge_gate(
            _request(phase, utts, guard=bool(kwargs)), timeout_sec=1.0,
            config=gr.JUDGE_CONFIG, transport=transport, breaker=gr.replay_breaker(),
            log=lambda **f: None, min_speech_ms=0,
            voicemail_shape=agent_mod._voicemail_shaped, **kwargs)

    async def test_willing_people_who_echo_carrier_words_keep_their_grant(self):
        # Rule (b): today's judge grants all five (real model, 2 of 2 each);
        # the first grant veto turned every one into carrier_grant_veto.
        for phase, reply, raw in _ECHO_GRANTS:
            window = (("pre_question", "Yes"), ("post_question", reply))
            for kwargs in ({}, _armed()):
                decision = await self._gate(phase, window, raw, kwargs)
                self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED,
                                 (reply, bool(kwargs)))
                self.assertIsNone(decision.guard_rejected_reason, reply)
            # The same reply alone in the window (no other words to lean on).
            decision = await self._gate(phase, (("post_question", reply),), raw, _armed())
            self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED, reply)

    async def test_a_grant_on_recording_system_words_is_still_vetoed(self):
        for line in _RECORDING_LINES:
            raw = _json.dumps({"intent": "consent_granted", "evidence": line,
                               "confidence": 0.7})
            window = (("post_question", line),)
            decision = await self._gate(gate_judge.PHASE_CONSENT, window, raw, _armed())
            self.assertEqual(decision.intent, gate_judge.INTENT_UNCLEAR, line)
            self.assertEqual(decision.guard_rejected_reason,
                             gate_judge.GUARD_CARRIER_GRANT_VETO, line)
            off = await self._gate(gate_judge.PHASE_CONSENT, window, raw, {})
            self.assertEqual(off.intent, gate_judge.INTENT_CONSENT_GRANTED, line)

    async def test_carrier_status_words_keep_todays_grant_and_lose_the_callback(self):
        for line in _STATUS_LINES:
            self.assertFalse(agent_mod._carrier_grant_shaped(line), line)
            self.assertTrue(agent_mod._carrier_callback_shaped(line), line)
            raw = _json.dumps({"intent": "consent_granted", "evidence": line,
                               "confidence": 0.7})
            decision = await self._gate(gate_judge.PHASE_CONSENT,
                                        (("post_question", line),), raw, _armed())
            self.assertEqual(decision.intent, gate_judge.INTENT_CONSENT_GRANTED, line)

    def test_the_recording_shape_is_a_subset_of_the_callback_shape(self):
        # So a vetoed grant also arms the latch the way every other carrier
        # reading does (`carrier_window_shaped`), with no special case.
        for line in _RECORDING_LINES:
            self.assertTrue(agent_mod._carrier_grant_shaped(line), line)
            self.assertTrue(agent_mod._carrier_callback_shaped(line), line)

    def test_person_markers_and_human_phrasing_never_read_as_recording(self):
        for text in (
                "Yes, you may hang up later, go ahead.",
                "Yes, please go ahead, you can record.",
                "Okay, record it, no problem.",
                "Sure, I will leave a message for him.",
                "Haan, leave a message on WhatsApp also.",
                "Yes go ahead. Please leave a message if I drop.",
                "Okay, after the beep? Fine.",
                "Yes. Driving, leave a message.",
        ):
            self.assertFalse(agent_mod._carrier_grant_shaped(text), text)
        self.assertFalse(agent_mod._carrier_grant_shaped(
            "Please leave a message after the tone.", "Who is this?\nPlease leave a message after the tone."))


_ARMED_ENV = ON


class GrantVetoThroughTheWiring(_Base):
    """The vetoed grant and the reviewer's identity pairs, end to end."""

    def _replay(self, fixture, responses, env):
        with mock.patch.dict(os.environ, env, clear=False):
            return gr.replay(fixture, driver=gr.drive_with_judge(mode="llm", responses=responses))

    def _decisions(self, result):
        return [(r.error_category, r.fields.get("rejection_reason"), r.fields.get("phase"))
                for r in result.logs if r.error_type == "phone_gate_decision"]

    def test_identity_confirmed_disarms_the_grant_veto(self):
        # Review MUST-FIX 1: these identity replies are judged
        # identity_confirmed but their words make the latch carrier-owned;
        # today's bot reaches screening, so S08 on must too.
        for identity, consent in (
                ("Haan, aap jis number pe call kar rahe ho wahi hai.",
                 "Yes, the number you are calling is correct, go ahead."),
                ("Yes, the person you're calling.",
                 "Okay go ahead. This number is not reachable on WhatsApp though."),
                # Recording-shaped words with no person marker: only the
                # identity_confirmed verdict keeps this grant (the arming rule).
                ("Yes, the person you're calling.",
                 "Okay, go ahead. Please leave a message after the tone."),
        ):
            fixture = _fixture("lane_i_idpair", identity=_ID, speech=(
                (2700, 3600, 3900, 4000, identity),
                (12000, 13600, 13900, 14000, consent)))
            grant = gr.judge_json("consent_granted", consent)
            responses = {"identity": [(gr.judge_json("identity_confirmed", identity), 600)],
                         "consent": [(grant, 700)], "consent_retry": [(grant, 700)]}
            off = self._replay(fixture, responses, {})
            on = self._replay(fixture, responses, _ARMED_ENV)
            self.assertEqual(off.decision, phone.CLASSIFY_HUMAN, identity)
            self.assertEqual(on.decision, off.decision, identity)
            self.assertEqual([s.kind for s in on.spoken], [s.kind for s in off.spoken])
            self.assertEqual(self._decisions(on), self._decisions(off))

    def test_a_vetoed_grant_reasks_once_then_defers_never_machine_or_callback(self):
        # Review NICE 3: a carrier at identity (judged unclear, or busy and
        # vetoed), then a voicemail system whose words a judge granted: one
        # re-ask, then the spoken pre-disclosure deferral. Never a machine
        # hang-up, never a callback. OFF (today) grants it.
        carrier = "The person you are calling is not available."
        vm = "Please leave a message after the tone."
        grant_vm = gr.judge_json("consent_granted", vm)
        for identity_raw in (gr.judge_json("unclear", ""),
                             gr.judge_json("not_now_busy", carrier)):
            fixture = _fixture("lane_i_vm", identity=_ID, speech=(
                (2700, 3600, 3900, 4000, carrier),
                (12000, 13600, 13900, 14000, vm),
                (24000, 25600, 25900, 26000, vm)))
            responses = {"identity": [(identity_raw, 600)], "consent": [(grant_vm, 700)],
                         "consent_retry": [(grant_vm, 700)]}
            off = self._replay(fixture, responses, {})
            self.assertEqual(off.decision, phone.CLASSIFY_HUMAN)
            on = self._replay(fixture, responses, _ARMED_ENV)
            self.assertEqual(on.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
            kinds = [s.kind for s in on.spoken]
            self.assertEqual(kinds.count("reask"), 1, kinds)
            decisions = self._decisions(on)
            self.assertEqual([d[1] for d in decisions if d[2] in ("consent", "consent_retry")],
                             [gate_judge.GUARD_CARRIER_GRANT_VETO] * 2)
            self.assertNotIn(on.decision, (phone.CLASSIFY_CALLBACK_REQUESTED,
                                           phone.CLASSIFY_MACHINE))
            self.assertFalse(on.glue.spoke.person_confirmed)


class WiringArming(_Base):
    def _wiring(self):
        latch = gate_judge.HumanSpeechLatch()
        wiring = agent_mod._GateJudgeWiring(
            capture=None, latch=latch,
            question_anchor=lambda: None, mode=gate_judge.GATE_JUDGE_MODE_LLM)
        return wiring, latch

    def test_grant_predicate_only_when_on_and_before_an_identity_confirmation(self):
        wiring, latch = self._wiring()
        off_req = _request(gate_judge.PHASE_CONSENT, (), guard=False)
        on_req = _request(gate_judge.PHASE_CONSENT, (), guard=True)
        self.assertIsNone(wiring.carrier_grant_shape(off_req))
        self.assertIs(wiring.carrier_grant_shape(on_req), agent_mod._carrier_grant_shaped)
        # A carrier-owned latch (not a person) keeps both vetoes armed ...
        latch.mark("identity")
        latch.note_carrier_reply(person_before=False)
        self.assertIsNotNone(wiring.carrier_shape(on_req))
        self.assertIsNotNone(wiring.carrier_grant_shape(on_req))
        # ... until the identity reply is judged identity_confirmed: then the
        # grant veto is off for the call (the callback veto is unchanged).
        wiring.note_identity_verdict(gate_judge.INTENT_IDENTITY_CONFIRMED)
        self.assertIsNone(wiring.carrier_grant_shape(on_req))
        self.assertIsNotNone(wiring.carrier_shape(on_req))
        wiring.note_identity_verdict(gate_judge.INTENT_UNCLEAR)
        self.assertIsNone(wiring.carrier_grant_shape(on_req), "it never re-arms")
