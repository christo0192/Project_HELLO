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
* the carrier veto is a separate, deterministic judgment of the words
  (`agent._carrier_callback_shaped`): it can only take a callback
  (`carrier_guard_failure`) or a grant (`carrier_grant_failure`) away before
  a person was confirmed, never add one.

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


class RecordedVeto(_Base, unittest.IsolatedAsyncioTestCase):
    async def _judge(self, phase, window, raw, *, guard=True, carrier=True):
        transport = _OneShotTransport(raw)
        utts = [_utt(i, text, tag) for i, (tag, text) in enumerate(window)]
        decision = await gate_judge.judge_gate(
            _request(phase, utts, guard=guard), timeout_sec=1.0, config=gr.JUDGE_CONFIG,
            transport=transport, breaker=gr.replay_breaker(), log=lambda **f: None,
            min_speech_ms=0, voicemail_shape=agent_mod._voicemail_shaped,
            carrier_shape=agent_mod._carrier_callback_shaped if carrier else None)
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
        shape = agent_mod._carrier_callback_shaped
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
