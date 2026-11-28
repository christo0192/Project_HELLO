"""M036 S08: the narrow carrier-to-callback veto (PHONE_CARRIER_CALLBACK_GUARD).

RCA (Executive 4, Early F1): an Indian carrier's forwarded-call message
("I'm sorry, this person is not available.", often followed by "If you would
like to leave an additional message, please reply after the tone.") was
judged ``not_now_busy`` at the consent re-ask, and the bot offered a callback
to a machine. With the slice ON (and the master PHONE_M036_BUNDLE ON), and
only before a person was confirmed:

* the judge's busy verdict on carrier-shaped words is ``unclear``
  (``carrier_callback_veto``), never a callback;
* the legacy classifier (legacy mode, the judge-unavailable fallback and the
  identity reader) does the same;
* the judge prompt at identity/consent/consent_retry says a recorded carrier
  message is never ``not_now_busy``;
* a person's own unavailability ("I'm sorry, I'm not available right now")
  keeps the existing callback path.

Driven through the real readers, wiring and judge on the replay harness's
virtual clock with recorded judge answers (`tests/gate_replay.py`), through
the real `phone.run_phone_gate` for the identity route, and at unit level.
All text is synthetic (shapes taken from the anonymised RCA; no transcript is
copied). No network.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import types
import unittest
from unittest import mock

from tests import gate_replay as gr  # installs the SDK stub first
from tests.test_phone_conversational_gate import NAME, _GateHarness, _RecordingClient
from tests.test_phone_gate_judge_wiring import _fixture

import agent as agent_mod  # noqa: E402
import gate_judge  # noqa: E402
import phone  # noqa: E402

ROOT = Path(__file__).resolve().parents[3]
VOICE = ROOT / "app/voice-livekit"

FLAG = "PHONE_CARRIER_CALLBACK_GUARD"
MASTER = "PHONE_M036_BUNDLE"
ON = {MASTER: "on", FLAG: "on"}
#: Every state that must equal the baseline (unset).
OFF_STATES = (
    {},
    {MASTER: "off", FLAG: "on"},     # master OFF overrides child ON
    {FLAG: "on"},                     # master unset
    {MASTER: "on", FLAG: "off"},
    {MASTER: "on"},
    {MASTER: "on", FLAG: "true"},     # malformed child
    {MASTER: "yes", FLAG: "on"},      # malformed master
)

_BUSY_CB = {"day_text": "", "time_text": "", "resolved_ist": None}

#: Labelled strong-machine fixtures (synthetic, RCA-shaped).
CARRIER = (
    "I'm sorry, this person is not available.",
    "This person is not available.",
    "Sorry, this person is not available.",
    "person is not available.",
    "I'm sorry, this person is not available.\n"
    "If you would like to leave an additional message, please reply after the tone.",
    "When you have finished recording, you may hang up.",
    "Message, when you have finished recording you may hang up.",
    "Your call has been forwarded to an automated voice messaging system.",
    "The person you're trying to reach is not available. At the tone, please record your message.",
    "The person you are calling\nis not available right now",
    "I'm sorry, this\nperson is not available.",
    "Aap jis number par call kar rahe hain vah abhi vyast hai",
    # The recording-instruction branch with the system's own framing.
    "Please leave a message after the tone.",
    "Leave a message after the beep.",
    "You have reached the voice mail, leave your message.",
    "If you would like to leave a message, stay on the line.",
)
#: Labelled human controls: none may be vetoed.
HUMAN = (
    "I'm sorry, I'm not available right now.",
    "Sorry, I'm not available right now, call me in the evening.",
    "No, no, currently I am not available.",
    "She is not available, call after six.",
    "This person is not available, he is at work.",
    "The person is not available right now, they are travelling.",
    "I thought it said leave a message after the tone, can you call me later?",
    "It went to voicemail, call back later.",
    "Who is the person you're calling for?",
    "Hello? This person is not available?",
    "abhi nahi, baad mein call karo",
    "Can you call me later? I'm a little busy.",
    "Please call me back later.",
    "Not now, tomorrow.",
    "Not available",
    "not available right now",
    "I am busy right now",
    # Review fix: pronoun-free human replies the first cut vetoed.
    "Driving, leave a message.",
    "Sorry, this person is not available, call after six.",
    "This person is not available, try after 6.",
    "The person is not available, call in an hour.",
    "This person is not available, back in ten minutes.",
    "Haan, busy hoon.",
)
#: Review fix: these stay carrier-shaped (no person marker): a carrier says
#: "please call later / after some time", so neither is a person's time.
CARRIER_LATER = (
    "I'm sorry, this person is not available. Please call later.",
    "The number you are calling is not reachable, please call after some time.",
)


def _env(values):
    return mock.patch.dict(os.environ, values, clear=False)


def _clean_env():
    """Remove both switches so each case states its own."""
    patcher = mock.patch.dict(os.environ, {}, clear=False)
    patcher.start()
    for key in (MASTER, FLAG):
        os.environ.pop(key, None)
    return patcher


class _Base(unittest.TestCase):
    def setUp(self):
        self._p = _clean_env()
        self.addCleanup(self._p.stop)


# ── the flag reader ──────────────────────────────────────────────────────


class FlagReader(_Base):
    def test_master_child_matrix_unset_trimmed_and_malformed(self):
        values = (None, "", "off", "false", "true", "1", "invalid", "on", " ON ", "On\n")
        for master in values:
            for child in values:
                env = {k: v for k, v in {MASTER: master, FLAG: child}.items() if v is not None}
                with mock.patch.dict(os.environ, env, clear=True):
                    self.assertEqual(
                        phone.phone_carrier_callback_guard_enabled(),
                        master in ("on", " ON ", "On\n") and child in ("on", " ON ", "On\n"),
                        (master, child))


# ── the deterministic shape ──────────────────────────────────────────────


class CarrierShape(_Base):
    def test_every_labelled_carrier_fixture_is_shaped(self):
        for text in CARRIER:
            self.assertTrue(agent_mod._carrier_callback_shaped(text), text)

    def test_no_human_control_is_shaped(self):
        for text in HUMAN:
            self.assertFalse(agent_mod._carrier_callback_shaped(text), text)

    def test_a_carriers_later_is_not_a_persons_time(self):
        for text in CARRIER_LATER:
            self.assertTrue(agent_mod._carrier_callback_shaped(text), text)

    def test_leave_a_message_needs_the_systems_framing(self):
        # Review fix: bare "leave a message" is a person's instruction.
        for text in ("Driving, leave a message.", "Busy, leave a message.",
                     "Leave a message.", "record a message"):
            self.assertFalse(agent_mod._carrier_callback_shaped(text), text)
        for text in ("Please leave a message.", "Kindly record your message.",
                     "Leave your message at the tone.",
                     "This is the voicemail of the subscriber, record a message."):
            self.assertTrue(agent_mod._carrier_callback_shaped(text), text)

    def test_a_spelled_out_time_is_a_person_marker(self):
        carrier = "Sorry, this person is not available."
        self.assertTrue(agent_mod._carrier_callback_shaped(carrier))
        for tail in ("call after six.", "after 6.", "come back by nine.",
                     "in an hour.", "after half an hour.", "in 10 minutes."):
            self.assertFalse(agent_mod._carrier_callback_shaped(f"{carrier} {tail}"), tail)
        # The tone / beep is never a time.
        self.assertTrue(agent_mod._carrier_callback_shaped(
            "This person is not available. Please leave a message after the tone."))

    def test_a_person_marker_anywhere_in_the_context_wins(self):
        carrier = "I'm sorry, this person is not available."
        self.assertTrue(agent_mod._carrier_callback_shaped(carrier, carrier))
        self.assertFalse(agent_mod._carrier_callback_shaped(
            carrier, "Hello? Who is this?\n" + carrier))
        self.assertFalse(agent_mod._carrier_callback_shaped(
            carrier, carrier + "\nShe will be back at 6 pm."))

    def test_split_final_is_read_joined_both_orders_of_the_halves(self):
        self.assertTrue(agent_mod._carrier_callback_shaped("I'm sorry, this\nperson is not available."))
        self.assertTrue(agent_mod._carrier_callback_shaped(
            "The person you are calling\nis not available right now"))
        # Neither half alone of a non-subject split is enough on its own…
        self.assertFalse(agent_mod._carrier_callback_shaped("is not available right now"))
        # …and a person's own words never become a carrier by joining.
        self.assertFalse(agent_mod._carrier_callback_shaped("I'm sorry\nI'm not available right now"))

    def test_no_broad_not_available_rule_and_legacy_readers_unchanged(self):
        for text in ("Not available.", "Currently not available.", "is not available"):
            self.assertFalse(agent_mod._carrier_callback_shaped(text), text)
        # The veto shape never feeds the machine readers.
        self.assertFalse(agent_mod._is_machine_text("I'm sorry, this person is not available."))
        self.assertFalse(agent_mod._voicemail_shaped("I'm sorry, this person is not available."))

    def test_non_text_is_never_shaped(self):
        for value in (None, "", "   ", 3, b"person is not available"):
            self.assertFalse(agent_mod._carrier_callback_shaped(value))


# ── the legacy classifier ────────────────────────────────────────────────

#: Carrier words the legacy busy rules route to a callback (no machine match).
LEGACY_CARRIER = "I'm sorry, this person is not available. Please call later."


class LegacyClassifier(_Base):
    def test_baseline_routes_the_carrier_to_a_callback(self):
        # Proof the fixture exercises the feature: without it, a callback.
        self.assertEqual(agent_mod.classify_answer_text(LEGACY_CARRIER),
                         phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_on_vetoes_before_a_person_latched_and_logs_a_category_only(self):
        with _env(ON), mock.patch.object(agent_mod, "_log") as log:
            self.assertIsNone(agent_mod.classify_answer_text(LEGACY_CARRIER))
        calls = [c for c in log.info.call_args_list
                 if c.kwargs.get("error_type") == "phone_carrier_callback_veto"]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].kwargs, {"error_type": "phone_carrier_callback_veto",
                                           "error_category": "legacy"})

    def test_on_after_a_confirmed_person_keeps_the_callback(self):
        with _env(ON):
            self.assertEqual(
                agent_mod.classify_answer_text(LEGACY_CARRIER, candidate_spoke=True),
                phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_off_states_equal_the_baseline_on_every_fixture(self):
        texts = CARRIER + HUMAN + (LEGACY_CARRIER, "", "Yes, go ahead.", "Okay but I am driving")
        baseline = {(t, s): agent_mod.classify_answer_text(t, candidate_spoke=s)
                    for t in texts for s in (False, True)}
        for state in OFF_STATES:
            with mock.patch.dict(os.environ, state, clear=False):
                got = {(t, s): agent_mod.classify_answer_text(t, candidate_spoke=s)
                       for t in texts for s in (False, True)}
            self.assertEqual(got, baseline, state)

    def test_on_changes_only_carrier_callbacks(self):
        texts = CARRIER + HUMAN + (LEGACY_CARRIER, "Yes, go ahead.", "No thanks")
        for text in texts:
            off = agent_mod.classify_answer_text(text)
            with _env(ON):
                on = agent_mod.classify_answer_text(text)
            if off == phone.CLASSIFY_CALLBACK_REQUESTED and agent_mod._carrier_callback_shaped(text):
                self.assertIsNone(on, text)
            else:
                self.assertEqual(on, off, text)
        # Every human control that scheduled before still schedules.
        for text in HUMAN:
            if agent_mod.classify_answer_text(text) == phone.CLASSIFY_CALLBACK_REQUESTED:
                with _env(ON):
                    self.assertEqual(agent_mod.classify_answer_text(text),
                                     phone.CLASSIFY_CALLBACK_REQUESTED, text)


# ── the judge guard and prompt (unit) ────────────────────────────────────


def _utt(idx, text, tag=gate_judge.TAG_POST_QUESTION):
    return gate_judge.GateUtterance(
        idx=idx, text=text, final_arrival_ms=1000 + idx, segment_start_ms=900 + idx,
        segment_end_ms=950 + idx, segment_speech_ms=800, tag=tag)


def _verdict(intent, evidence):
    return gate_judge.JudgeVerdict(intent=intent, evidence=evidence, confidence=0.9)


class JudgeGuardUnit(_Base):
    shape = staticmethod(agent_mod._carrier_callback_shaped)

    def test_busy_on_carrier_is_vetoed_only_at_pre_human_phases_with_a_predicate(self):
        shown = (_utt(0, "I'm sorry, this person is not available."),)
        busy = _verdict(gate_judge.INTENT_NOT_NOW_BUSY, "this person is not available")
        for phase in (gate_judge.PHASE_IDENTITY, gate_judge.PHASE_CONSENT,
                      gate_judge.PHASE_CONSENT_RETRY):
            self.assertEqual(gate_judge.carrier_guard_failure(
                busy, shown, phase=phase, carrier_shape=self.shape),
                gate_judge.GUARD_CARRIER_CALLBACK_VETO)
            self.assertIsNone(gate_judge.carrier_guard_failure(busy, shown, phase=phase))
        for phase in (gate_judge.PHASE_CALLBACK_TIME, gate_judge.PHASE_POST_CONSENT,
                      gate_judge.PHASE_QNA_CLOSE):
            self.assertIsNone(gate_judge.carrier_guard_failure(
                busy, shown, phase=phase, carrier_shape=self.shape), phase)

    def test_other_intents_and_human_words_are_never_vetoed(self):
        carrier = (_utt(0, "I'm sorry, this person is not available."),)
        for intent in gate_judge.INTENTS:
            if intent == gate_judge.INTENT_NOT_NOW_BUSY:
                continue
            self.assertIsNone(gate_judge.carrier_guard_failure(
                _verdict(intent, "this person is not available"), carrier,
                phase=gate_judge.PHASE_CONSENT, carrier_shape=self.shape), intent)
        human = (_utt(0, "Sorry, I'm not available right now."),)
        self.assertIsNone(gate_judge.carrier_guard_failure(
            _verdict(gate_judge.INTENT_NOT_NOW_BUSY, "I'm not available right now"), human,
            phase=gate_judge.PHASE_CONSENT, carrier_shape=self.shape))

    def test_split_finals_and_person_words_elsewhere_in_the_window(self):
        busy = _verdict(gate_judge.INTENT_NOT_NOW_BUSY, "person is not available")
        split = (_utt(0, "I'm sorry, this"), _utt(1, "person is not available."))
        self.assertEqual(gate_judge.carrier_guard_failure(
            busy, split, phase=gate_judge.PHASE_CONSENT_RETRY, carrier_shape=self.shape),
            gate_judge.GUARD_CARRIER_CALLBACK_VETO)
        # A person's words heard earlier in the window (even pre-question) win.
        mixed = (_utt(0, "Hello? Who is calling?", tag=gate_judge.TAG_PRE_QUESTION),
                 _utt(1, "This person is not available."))
        self.assertIsNone(gate_judge.carrier_guard_failure(
            busy, mixed, phase=gate_judge.PHASE_CONSENT, carrier_shape=self.shape))

    def test_a_broken_predicate_never_vetoes(self):
        def boom(*_a):
            raise RuntimeError("x")
        self.assertIsNone(gate_judge.carrier_guard_failure(
            _verdict(gate_judge.INTENT_NOT_NOW_BUSY, "this person is not available"),
            (_utt(0, "This person is not available."),),
            phase=gate_judge.PHASE_CONSENT, carrier_shape=boom))

    def test_prompt_bytes_off_and_on_by_phase(self):
        for phase in gate_judge.PHASES:
            off = gate_judge.build_judge_messages(
                gate_judge.GateJudgeRequest(phase=phase, bot_line="x", utterances=()))
            self.assertEqual(off[0]["content"], gate_judge._JUDGE_SYSTEM_PROMPT)
            on = gate_judge.build_judge_messages(gate_judge.GateJudgeRequest(
                phase=phase, bot_line="x", utterances=(), carrier_guard=True))
            if phase in gate_judge.CARRIER_GUARD_PHASES:
                self.assertEqual(on[0]["content"], gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER)
            else:
                self.assertEqual(on[0]["content"], gate_judge._JUDGE_SYSTEM_PROMPT, phase)
            self.assertEqual(on[1], off[1], "the DATA message never changes")

    def test_on_prompt_is_the_off_prompt_plus_the_carrier_rule_only(self):
        off, on = gate_judge._JUDGE_SYSTEM_PROMPT, gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER
        self.assertNotIn("another live person", off)
        self.assertIn("is never not_now_busy", on)
        self.assertIn('"text":"I\'m sorry, this person is not available."', on)
        # Removing the two inserted pieces gives back the OFF bytes exactly.
        back = on.replace(gate_judge._CARRIER_BUSY_RULE_ON, gate_judge._CARRIER_BUSY_RULE_OFF)
        back = back.replace(gate_judge._CARRIER_EXAMPLES_ON, "")
        self.assertEqual(back, off)
        self.assertNotEqual(gate_judge.PROMPT_VERSION_CARRIER, gate_judge.PROMPT_VERSION)
        # Each synthetic example is valid output for the parser.
        for line in gate_judge._CARRIER_EXAMPLES_ON.splitlines():
            if not line.startswith("DATA "):
                self.assertIsInstance(gate_judge.parse_judge_output(line), gate_judge.JudgeVerdict)

    def test_on_prompt_agrees_with_the_deterministic_guard(self):
        # Review fix: the guard makes a busy verdict on "this person is not
        # available" unclear, so the ON prompt teaches unclear for it too:
        # never voicemail_machine (a relative says the same words, and a
        # machine verdict hangs up silently).
        lines = gate_judge._CARRIER_EXAMPLES_ON.splitlines()
        rca = lines.index(
            'DATA {"phase":"consent_retry","utterances":[{"order":1,"tag":"post_question",'
            '"text":"I\'m sorry, this person is not available."}]}')
        self.assertEqual(gate_judge.parse_judge_output(lines[rca + 1]).intent,
                         gate_judge.INTENT_UNCLEAR)
        rule = gate_judge._CARRIER_BUSY_RULE_ON
        machine_part = rule.split("Only a voicemail greeting", 1)[1]
        self.assertIn("is voicemail_machine", machine_part)
        self.assertNotIn("not available", machine_part)
        self.assertIn('this person is not available") are unclear', rule)
        self.assertNotIn('"intent":"voicemail_machine","evidence":"this person is not available"',
                         gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER)

    def test_decision_log_carries_the_prompt_version_actually_used(self):
        decision = gate_judge.GateDecision(intent="unclear", source="llm")
        self.assertIn(f"pv:{gate_judge.PROMPT_VERSION}_", gate_judge.decision_schema(
            evidence_len=0, n_tagged=0, acoustic_ms=None, confidence=None, rejudges=0))
        self.assertIn(f"pv:{gate_judge.PROMPT_VERSION_CARRIER}_", gate_judge.decision_schema(
            evidence_len=0, n_tagged=0, acoustic_ms=None, confidence=None, rejudges=0,
            prompt_version=gate_judge.PROMPT_VERSION_CARRIER))
        sink = []
        gate_judge.log_decision(decision, phase="consent", log=lambda **f: sink.append(f))
        self.assertIn(f"pv:{gate_judge.PROMPT_VERSION}_", sink[0]["schema"])


class _OneShotTransport:
    def __init__(self, content):
        self.content, self.bodies = content, []

    async def request(self, *, method, url, json=None, headers=None, timeout=None):  # noqa: A002
        self.bodies.append(json)
        return types.SimpleNamespace(
            status_code=200, json=lambda: {"choices": [{"message": {"content": self.content}}]})


class JudgeGateUnit(unittest.IsolatedAsyncioTestCase):
    async def _judge(self, phase, text, raw, *, carrier=True, guard=True):
        transport = _OneShotTransport(raw)
        request = gate_judge.GateJudgeRequest(
            phase=phase, bot_line="line", utterances=(_utt(0, text),), carrier_guard=guard)
        logs = []
        decision = await gate_judge.judge_gate(
            request, timeout_sec=1.0, config=gr.JUDGE_CONFIG, transport=transport,
            breaker=gr.replay_breaker(), log=lambda **f: logs.append(f),
            carrier_shape=agent_mod._carrier_callback_shaped if carrier else None)
        return decision, transport, logs

    async def test_judge_busy_on_carrier_becomes_unclear_with_the_guard_reason(self):
        decision, transport, logs = await self._judge(
            gate_judge.PHASE_CONSENT_RETRY, "I'm sorry, this person is not available.",
            gr.judge_json("not_now_busy", "this person is not available", callback=_BUSY_CB))
        self.assertEqual(decision.intent, gate_judge.INTENT_UNCLEAR)
        self.assertEqual(decision.guard_rejected_reason, gate_judge.GUARD_CARRIER_CALLBACK_VETO)
        self.assertIsNone(decision.callback)
        self.assertEqual(transport.bodies[0]["messages"][0]["content"],
                         gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER)
        line = [f for f in logs if f.get("error_type") == "phone_gate_decision"][0]
        self.assertEqual(line["error_category"], "llm.unclear")
        self.assertEqual(line["rejection_reason"], "carrier_callback_veto")
        self.assertIn(f"pv:{gate_judge.PROMPT_VERSION_CARRIER}_", line["schema"])
        self.assertNotIn("person", json.dumps(logs))

    async def test_post_consent_carrier_is_the_negative_control(self):
        # After consent the revocation reading is untouched: same prompt bytes
        # and the busy verdict still acts, even with a predicate passed.
        decision, transport, _ = await self._judge(
            gate_judge.PHASE_POST_CONSENT, "I'm sorry, this person is not available.",
            gr.judge_json("not_now_busy", "this person is not available", callback=_BUSY_CB))
        self.assertEqual(decision.intent, gate_judge.INTENT_NOT_NOW_BUSY)
        self.assertIsNone(decision.guard_rejected_reason)
        self.assertEqual(transport.bodies[0]["messages"][0]["content"],
                         gate_judge._JUDGE_SYSTEM_PROMPT)

    async def test_without_the_predicate_the_busy_verdict_acts(self):
        decision, transport, _ = await self._judge(
            gate_judge.PHASE_CONSENT, "I'm sorry, this person is not available.",
            gr.judge_json("not_now_busy", "this person is not available", callback=_BUSY_CB),
            carrier=False, guard=False)
        self.assertEqual(decision.intent, gate_judge.INTENT_NOT_NOW_BUSY)
        self.assertEqual(transport.bodies[0]["messages"][0]["content"],
                         gate_judge._JUDGE_SYSTEM_PROMPT)

    async def test_human_busy_keeps_the_callback_with_the_guard_on(self):
        decision, _, _ = await self._judge(
            gate_judge.PHASE_CONSENT, "Sorry, I'm not available right now.",
            gr.judge_json("not_now_busy", "I'm not available right now", callback=_BUSY_CB))
        self.assertEqual(decision.intent, gate_judge.INTENT_NOT_NOW_BUSY)
        self.assertIsNone(decision.guard_rejected_reason)


# ── the real readers + wiring + judge on the replay clock ────────────────

#: The RCA shape: no identity reply, no consent reply, then the carrier
#: message after the consent re-ask is the reply the judge reads.
def _carrier_fixture(*texts, identity=None, gap=1200):
    speech, start = [], 12000
    for text in texts:
        speech.append((start, start + 1800, start + 2100, start + 2200, text))
        start += 1800 + gap
    return _fixture("carrier", speech=tuple(speech), identity=identity)


class _CapturingTransport(gr.ReplayJudgeTransport):
    systems: list[str] = []

    async def request(self, *, method, url, json=None, headers=None, timeout=None):  # noqa: A002
        _CapturingTransport.systems.append(json["messages"][0]["content"])
        return await super().request(method=method, url=url, json=json,
                                     headers=headers, timeout=timeout)


class _CallbackClient:
    def __init__(self):
        self.propose_calls, self.confirm_calls = [], []

    async def propose_callback(self, attempt_id, starts_at):
        self.propose_calls.append(starts_at)
        return phone.PhoneApiOutcome(True, "proposal_valid"), None

    async def confirm_callback(self, attempt_id, starts_at):
        self.confirm_calls.append(starts_at)
        return phone.PhoneApiOutcome(True, "ok")


def _run(fixture, responses, env, *, mode="llm", callback_client=None):
    _CapturingTransport.systems = []
    with mock.patch.dict(os.environ, env, clear=False), \
            mock.patch.object(gr, "ReplayJudgeTransport", _CapturingTransport):
        result = gr.replay(fixture, driver=gr.drive_with_judge(
            mode=mode, responses=responses, callback_client=callback_client))
    return result, list(_CapturingTransport.systems)


def _trace(result, systems):
    """A normalised ownership trace: everything the call did, in order."""
    return {
        "decision": result.decision,
        "identity_verdict": result.identity_verdict,
        "spoken": [(line.kind, line.text) for line in result.spoken],
        "consumed": list(result.consumed),
        "logs": [(r.error_type, r.error_category, r.fields.get("rejection_reason"),
                  r.fields.get("schema"), r.fields.get("phase")) for r in result.logs],
        "judge_calls": [(p, payload) for p, _t, payload in result.judge_transport.calls],
        "systems": systems,
        "callback_end": None if result.callback_end is None else result.callback_end.kind,
        "latch": (result.glue.spoke.spoke, result.glue.spoke.confirmed),
    }


def _decisions(result):
    return [(r.error_category, r.fields.get("rejection_reason"))
            for r in result.logs_of("phone_gate_decision")]


class _ReplayBase(unittest.TestCase):
    def setUp(self):
        self._p = _clean_env()
        self.addCleanup(self._p.stop)

    def assert_off_equivalence(self, fixture, responses, **kwargs):
        base = _trace(*_run(fixture, responses, {}, **kwargs))
        for state in OFF_STATES[1:]:
            self.assertEqual(_trace(*_run(fixture, responses, state, **kwargs)), base, state)
        return base


class ReplayConsent(_ReplayBase):
    BUSY = {"consent": [(gr.judge_json("not_now_busy", "this person is not available",
                                       callback=_BUSY_CB), 800)]}

    def test_judge_busy_on_carrier_offers_no_callback_when_on(self):
        fixture = _carrier_fixture("I'm sorry, this person is not available.")
        client = _CallbackClient()
        result, systems = _run(fixture, self.BUSY, ON, callback_client=client)
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        self.assertIsNone(result.callback_end)
        self.assertEqual((client.propose_calls, client.confirm_calls), ([], []))
        self.assertNotIn("callback", result.spoken_kinds())
        self.assertEqual(_decisions(result), [("llm.unclear", "carrier_callback_veto")])
        self.assertEqual(systems, [gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER])
        # Same latch effect as the busy verdict had: a deferral, never machine.
        self.assertTrue(result.glue.spoke.confirmed)
        self.assertEqual(result.logs_of("phone_classify_fallback_machine"), [])
        self.assertEqual(result.leaked_text_in_logs(), [])

    def test_baseline_offers_the_callback_and_every_off_state_equals_it(self):
        fixture = _carrier_fixture("I'm sorry, this person is not available.")
        base = self.assert_off_equivalence(fixture, self.BUSY, callback_client=_CallbackClient())
        self.assertEqual(base["decision"], phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertIsNotNone(base["callback_end"])
        self.assertIn(phone._CALLBACK_ASK_TIME_TEXT, [t for _k, t in base["spoken"]])
        self.assertEqual(base["systems"], [gate_judge._JUDGE_SYSTEM_PROMPT])

    def test_carrier_split_across_finals_is_vetoed(self):
        # Neither half reads as a carrier on its own; the judge is first asked
        # while the second half is still being spoken and says busy on the
        # first half. ON waits for the pending speech, re-judges the fuller
        # window, and the joined words veto the callback.
        self.assertFalse(agent_mod._carrier_callback_shaped("I'm sorry, this person is"))
        self.assertFalse(agent_mod._carrier_callback_shaped("not available."))
        fixture = _carrier_fixture("I'm sorry, this person is", "not available.", gap=600)
        responses = {"consent": [
            (gr.judge_json("not_now_busy", "this person is", callback=_BUSY_CB), 800),
            (gr.judge_json("not_now_busy", "not available", callback=_BUSY_CB), 800),
        ]}
        result, systems = _run(fixture, responses, ON)
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(_decisions(result), [("llm.unclear", "carrier_callback_veto")])
        self.assertEqual(len(systems), 2, "the fuller window is re-judged once")
        self.assertEqual([u["text"] for u in result.judge_transport.calls[1][2]["utterances"]],
                         ["I'm sorry, this person is", "not available."])
        self.assertTrue(result.logs_of("phone_gate_quiescence"))
        self.assertIn("_rj:1", result.logs_of("phone_gate_decision")[0].fields["schema"])
        # Baseline: the first half's busy verdict acts at once (one judge call).
        base, base_systems = _run(fixture, responses, {})
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(len(base_systems), 1)
        self.assertEqual(base.logs_of("phone_gate_quiescence"), [])

    # Review fix: a person who speaks right after a carrier prompt on the same
    # leg. The judge is first asked on the carrier line alone while the
    # person's final is still pending; the veto must wait for it.
    CALL_WAITING = "The person you are calling is busy on another call, please hold."

    def _carrier_then_person(self, person, person_evidence):
        # The person starts ~100 ms after the carrier's VAD end_of_speech
        # (a fixture `gap` of 300 ms: the end event lands 256 ms after the
        # words). A smaller gap would emit start_of_speech inside the
        # carrier's still-open segment, which the SDK's VAD cannot do.
        fixture = _carrier_fixture(self.CALL_WAITING, person, gap=300)
        responses = {"consent": [
            (gr.judge_json("not_now_busy", "busy on another call", callback=_BUSY_CB), 800),
            (gr.judge_json("not_now_busy", person_evidence, callback=_BUSY_CB), 800),
        ]}
        return fixture, responses

    def _assert_no_talk_over(self, result):
        skipped = [r for r in result.logs_of("phone_gate_turn_barrier")
                   if r.error_category == "consent_turn_skipped"]
        self.assertEqual(skipped, [], "the person's turn is never dropped")

    def test_carrier_then_a_persons_busy_final_books_the_callback_like_off(self):
        self.assertTrue(agent_mod._carrier_callback_shaped(self.CALL_WAITING))
        fixture, responses = self._carrier_then_person(
            "Haan, busy hoon abhi, baad mein", "busy hoon abhi, baad mein")
        client = _CallbackClient()
        result, systems = _run(fixture, responses, ON, callback_client=client)
        self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertIsNotNone(result.callback_end)
        self.assertEqual(_decisions(result), [("llm.not_now_busy", None)])
        self.assertEqual(len(systems), 2, "the veto waited and re-judged the fuller window")
        self.assertEqual([u["text"] for u in result.judge_transport.calls[1][2]["utterances"]],
                         [self.CALL_WAITING, "Haan, busy hoon abhi, baad mein"])
        self.assertNotIn("reask", result.spoken_kinds())
        self._assert_no_talk_over(result)
        self.assertEqual(result.leaked_text_in_logs(), [])
        base, _ = _run(fixture, responses, {}, callback_client=_CallbackClient())
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual([k for k in base.spoken_kinds()], result.spoken_kinds())

    def test_carrier_then_a_persons_final_with_no_marker_waits_before_the_veto(self):
        # No marker in the person's words: the veto still applies, but only
        # once their final has arrived (line quiet), never over them.
        person = "Haan ji, busy."
        self.assertTrue(agent_mod._carrier_callback_shaped(
            self.CALL_WAITING + "\n" + person))
        fixture, responses = self._carrier_then_person(person, "Haan ji, busy")
        result, systems = _run(fixture, responses, ON, callback_client=_CallbackClient())
        self.assertEqual(len(systems), 2, "the veto waited for the pending final")
        self.assertEqual([u["text"] for u in result.judge_transport.calls[1][2]["utterances"]],
                         [self.CALL_WAITING, person])
        self.assertEqual(_decisions(result)[0], ("llm.unclear", "carrier_callback_veto"))
        self.assertTrue(result.logs_of("phone_gate_quiescence"))
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self._assert_no_talk_over(result)
        base, _ = _run(fixture, responses, {}, callback_client=_CallbackClient())
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_carrier_veto_with_nothing_pending_acts_at_once(self):
        # Negative control: the wait is only taken while speech is pending.
        fixture = _carrier_fixture(self.CALL_WAITING)
        responses = {"consent": [(gr.judge_json(
            "not_now_busy", "busy on another call", callback=_BUSY_CB), 800)]}
        result, systems = _run(fixture, responses, ON)
        self.assertEqual(len(systems), 1)
        self.assertEqual(_decisions(result), [("llm.unclear", "carrier_callback_veto")])
        self.assertEqual(result.logs_of("phone_gate_quiescence"), [])

    def test_carrier_split_after_the_final_is_vetoed_on_the_joined_window(self):
        # The other ordering: both halves are final before the judge is asked
        # (one committed turn), and the verdict cites only the second half,
        # which alone is not a carrier: the joined window decides.
        fixture = _fixture("split_after", speech=(
            (12000, 12900, 13100, None, "I'm sorry, this person is"),
            (13300, 14600, 14800, 15000, "not available."),
        ))
        responses = {"consent": [(gr.judge_json(
            "not_now_busy", "not available", callback=_BUSY_CB), 800)]}
        result, systems = _run(fixture, responses, ON)
        self.assertEqual(len(systems), 1)
        seen = [u["text"] for u in result.judge_transport.calls[0][2]["utterances"]]
        self.assertEqual(seen[:2], ["I'm sorry, this person is", "not available."])
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(_decisions(result), [("llm.unclear", "carrier_callback_veto")])
        base, _ = _run(fixture, responses, {})
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_fragment_heard_after_the_reask_is_vetoed_alone(self):
        # The split final STT leaves on its own ("person is not available.")
        # as the reply to the re-ask, with nothing accepted before it.
        fixture = _fixture("fragment", speech=(
            (17000, 18400, 18700, 18800, "person is not available."),))
        responses = {"consent": [(gr.judge_json(
            "not_now_busy", "person is not available", callback=_BUSY_CB), 800)]}
        result, _ = _run(fixture, responses, ON)
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertIn(("llm.unclear", "carrier_callback_veto"), _decisions(result))
        base, _ = _run(fixture, responses, {})
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_carrier_then_voicemail_instruction_in_one_window(self):
        fixture = _carrier_fixture(
            "I'm sorry, this person is not available.",
            "If you would like to leave an additional message, please reply after the tone.",
            gap=150)
        responses = {"consent": [(gr.judge_json(
            "not_now_busy", "this person is not available", callback=_BUSY_CB), 800)]}
        result, _ = _run(fixture, responses, ON)
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertNotIn("callback", result.spoken_kinds())

    def test_human_unavailability_keeps_the_callback_path_when_on(self):
        fixture = _carrier_fixture("I'm sorry, I'm not available right now.")
        responses = {"consent": [(gr.judge_json(
            "not_now_busy", "I'm not available right now", callback=_BUSY_CB), 800)]}
        client = _CallbackClient()
        result, _ = _run(fixture, responses, ON, callback_client=client)
        self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertIsNotNone(result.callback_end)
        self.assertEqual(_decisions(result)[0], ("llm.not_now_busy", None))
        base, _ = _run(fixture, responses, {}, callback_client=_CallbackClient())
        self.assertEqual(base.decision, result.decision)
        self.assertEqual([(l.kind, l.text) for l in base.spoken],
                         [(l.kind, l.text) for l in result.spoken])

    def test_pronoun_free_human_replies_keep_the_callback_path(self):
        # Review fix: a person's "Driving, leave a message." and a relative's
        # "…call after six." were vetoed by the first cut; ON now equals OFF.
        for text, evidence in (
                ("Driving, leave a message.", "Driving"),
                ("Sorry, this person is not available, call after six.", "call after six")):
            fixture = _carrier_fixture(text)
            responses = {"consent": [(gr.judge_json(
                "not_now_busy", evidence, callback=_BUSY_CB), 800)]}
            result, _ = _run(fixture, responses, ON, callback_client=_CallbackClient())
            self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED, text)
            self.assertEqual(_decisions(result), [("llm.not_now_busy", None)], text)
            base, _ = _run(fixture, responses, {}, callback_client=_CallbackClient())
            self.assertEqual(base.spoken_kinds(), result.spoken_kinds(), text)

    def test_human_quoting_voicemail_keeps_the_callback_path(self):
        fixture = _carrier_fixture(
            "I thought it said leave a message after the tone, can you call me later?")
        responses = {"consent": [(gr.judge_json(
            "not_now_busy", "can you call me later", callback=_BUSY_CB), 800)]}
        result, _ = _run(fixture, responses, ON)
        self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_confirmed_human_latch_disables_the_veto(self):
        fixture = _fixture("latched", identity=(0, 900, 2500), speech=(
            (2700, 3600, 3900, 4000, "Yes, this is Neha."),
            (12000, 13800, 14100, 14200, "This person is not available."),
        ))
        responses = {
            "identity": [(gr.judge_json("identity_confirmed", "Yes, this is Neha"), 700)],
            "consent": [(gr.judge_json("not_now_busy", "This person is not available",
                                       callback=_BUSY_CB), 800)],
        }
        result, _ = _run(fixture, responses, ON)
        self.assertEqual(result.identity_verdict, phone.PHONE_IDENTITY_SELF)
        self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertNotIn("carrier_callback_veto", [r for _c, r in _decisions(result)])

    def test_legacy_fallback_when_the_judge_times_out(self):
        fixture = _carrier_fixture(LEGACY_CARRIER)
        responses = {"consent": [(gr.JUDGE_TIMEOUT, 0)]}
        result, _ = _run(fixture, responses, ON)
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        self.assertTrue(result.logs_of("phone_carrier_callback_veto", "legacy"))
        self.assertIn(("legacy_fallback.unclear", "err.timeout"), _decisions(result))
        base, _ = _run(fixture, responses, {})
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(base.logs_of("phone_carrier_callback_veto"), [])

    def test_legacy_mode_is_consistent_with_the_judge(self):
        fixture = _carrier_fixture(LEGACY_CARRIER)
        result, systems = _run(fixture, {}, ON, mode="legacy")
        self.assertEqual(systems, [])
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        base = self.assert_off_equivalence(fixture, {}, mode="legacy")
        self.assertEqual(base["decision"], phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_silence_only_is_unchanged(self):
        fixture = _fixture("silent")
        base = self.assert_off_equivalence(fixture, {})
        on = _trace(*_run(fixture, {}, ON))
        self.assertEqual(on, base)
        self.assertEqual(base["decision"], phone.CLASSIFY_MACHINE)

    def test_on_with_no_carrier_words_equals_off_except_the_prompt(self):
        fixture = _carrier_fixture("Yes, go ahead.")
        responses = {"consent": [(gr.judge_json("consent_granted", "Yes, go ahead"), 700)]}
        off = _trace(*_run(fixture, responses, {}))
        on = _trace(*_run(fixture, responses, ON))
        self.assertEqual(off["systems"], [gate_judge._JUDGE_SYSTEM_PROMPT])
        self.assertEqual(on["systems"], [gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER])
        self.assertEqual(on["decision"], phone.CLASSIFY_HUMAN)
        strip = lambda t: {**t, "systems": None, "logs": [  # noqa: E731
            (a, b, c, None, e) for a, b, c, _d, e in t["logs"]]}
        self.assertEqual(strip(on), strip(off))

    def test_identity_judge_busy_on_carrier_fails_open_to_unclear(self):
        fixture = _fixture("identity_carrier", identity=(0, 900, 2500), speech=(
            (2700, 4400, 4700, 4800, "I'm sorry, this person is not available."),))
        responses = {"identity": [(gr.judge_json(
            "not_now_busy", "this person is not available", callback=_BUSY_CB), 700)]}
        result, _ = _run(fixture, responses, ON)
        self.assertEqual(result.identity_verdict, phone.PHONE_IDENTITY_UNCLEAR)
        self.assertEqual(_decisions(result)[0], ("llm.unclear", "carrier_callback_veto"))
        base, _ = _run(fixture, responses, {})
        self.assertEqual(base.identity_verdict, phone.PHONE_IDENTITY_UNAVAILABLE)


# ── the real gate's identity route (legacy identity reader) ──────────────


class GateIdentityRoute(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self._p = _clean_env()
        self.addCleanup(self._p.stop)
        os.environ["PHONE_GATE_FLOW"] = "conversational"

    async def _gate(self, harness, env, *, veto=True, latch=None):
        kwargs = dict(
            attempt_id="a1", client=_RecordingClient(harness),
            wait_for_participant=lambda: asyncio.sleep(0, result=object()),
            classify=harness.classify, say=harness.say, session_id="s1", epoch=1,
            next_candidate_turn=harness.next_candidate_turn,
            speak_gate_line=harness.speak_gate_line,
            mark_question_asked=harness.mark_question_asked, candidate_name=NAME,
        )
        if veto:
            # agent.py's wiring, verbatim (the session's latch, which the
            # identity reader has already set on the reply it read).
            gate_spoke = latch if latch is not None else gate_judge.HumanSpeechLatch()
            kwargs["carrier_callback_veto"] = lambda reply: agent_mod._identity_carrier_veto(
                reply, gate_spoke)
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(phone, "_default_phone_identity_inference", harness.infer):
            return await phone.run_phone_gate(**kwargs)

    async def test_carrier_unavailable_verdict_fails_open_to_consent_when_on(self):
        h = _GateHarness(replies=["I'm sorry, this person is not available.", "Yes."],
                         verdicts=["unavailable"])
        latch = gate_judge.HumanSpeechLatch()
        latch.note_reply("I'm sorry, this person is not available.", machine_match=False,
                         source=gate_judge.SPOKE_SOURCE_IDENTITY)
        result = await self._gate(h, ON, latch=latch)
        self.assertIn(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT, h.spoken)
        self.assertNotIn(phone.PHONE_CALLBACK_DEFERRAL_TEXT, h.spoken)
        self.assertEqual(h.classify_calls, 1)
        self.assertEqual(result.outcome, phone.CLASSIFY_HUMAN)
        # The carrier's words still latch (no new machine path) but they are
        # not a person, so the consent reader's veto stays armed.
        self.assertTrue(latch.confirmed)
        self.assertFalse(latch.person_confirmed)

    async def test_off_states_take_the_existing_unavailable_path(self):
        traces = []
        for env in ({},) + OFF_STATES[1:]:
            for veto in (True, False):
                h = _GateHarness(replies=["I'm sorry, this person is not available."],
                                 verdicts=["unavailable"])
                result = await self._gate(h, env, veto=veto)
                traces.append((tuple(h.spoken), tuple(h.events), result.outcome,
                               h.classify_calls))
        self.assertEqual(len(set(traces)), 1, traces)
        self.assertIn(phone.PHONE_CALLBACK_DEFERRAL_TEXT, traces[0][0])

    async def test_human_unavailability_keeps_the_callback_path_when_on(self):
        h = _GateHarness(replies=["She's in a meeting, can you call back after six?"],
                         verdicts=["unavailable"])
        await self._gate(h, ON)
        self.assertIn(phone.PHONE_CALLBACK_DEFERRAL_TEXT, h.spoken)
        self.assertNotIn(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT, h.spoken)

    async def test_the_reask_reply_is_after_a_confirmed_person_and_is_never_vetoed(self):
        h = _GateHarness(replies=["No, this is her brother.", "This person is not available."],
                         verdicts=["other_person", "unavailable"])
        await self._gate(h, ON)
        self.assertIn(phone.PHONE_CALLBACK_DEFERRAL_TEXT, h.spoken)

    async def test_a_broken_veto_never_changes_routing(self):
        h = _GateHarness(replies=["I'm sorry, this person is not available."],
                         verdicts=["unavailable"])

        def boom(_reply):
            raise RuntimeError("x")
        with mock.patch.dict(os.environ, ON), \
                mock.patch.object(phone, "_default_phone_identity_inference", h.infer):
            await phone.run_phone_gate(
                attempt_id="a1", client=_RecordingClient(h),
                wait_for_participant=lambda: asyncio.sleep(0, result=object()),
                classify=h.classify, say=h.say, session_id="s1", epoch=1,
                next_candidate_turn=h.next_candidate_turn,
                speak_gate_line=h.speak_gate_line,
                mark_question_asked=h.mark_question_asked, candidate_name=NAME,
                carrier_callback_veto=boom)
        self.assertIn(phone.PHONE_CALLBACK_DEFERRAL_TEXT, h.spoken)


# ── placement, wiring and isolation ──────────────────────────────────────


class Placement(unittest.TestCase):
    def test_schema_example_manifest_reader_and_browser_absence(self):
        schema = json.loads((ROOT / "config/environment.schema.json").read_text(encoding="utf-8"))
        example = (VOICE / ".env.example").read_text(encoding="utf-8")
        manifest = (VOICE / "fly.phone.toml").read_text(encoding="utf-8")
        browser = (VOICE / "fly.toml").read_text(encoding="utf-8")
        self.assertEqual(schema["components"]["voice-livekit"]["variables"][FLAG],
                         {"requiredInProduction": False, "secret": False})
        self.assertNotIn(FLAG, schema["components"]["api"]["variables"])
        self.assertIn(f"{FLAG}=off", example.splitlines())
        self.assertIn(f'  {FLAG} = "off"', manifest.splitlines())
        self.assertNotIn(FLAG, browser)
        source = (VOICE / "phone.py").read_text(encoding="utf-8")
        self.assertIn(f'(os.getenv("{FLAG}") or "").strip().lower() == "on"', source)
        self.assertIn("master_on = phone_m036_bundle.master_on()", source)  # M036 S11: the one master reader
        self.assertIn('(os.getenv("PHONE_M036_BUNDLE") or "").strip().lower() == "on"',
                      (VOICE / "phone_m036_bundle.py").read_text(encoding="utf-8"))

    def test_browser_and_r1_never_read_the_flag(self):
        for path in list(VOICE.glob("r1_*.py")) + [VOICE / "prompting.py", VOICE / "worker.py"]:
            if path.exists():
                self.assertNotIn(FLAG, path.read_text(encoding="utf-8"), path.name)
        # The only readers are the phone module and its gate.
        readers = sorted(p.name for p in VOICE.glob("*.py")
                         if f'os.getenv("{FLAG}"' in p.read_text(encoding="utf-8"))
        self.assertEqual(readers, ["phone.py"])

    def test_session_wiring_passes_the_identity_veto(self):
        source = (VOICE / "agent.py").read_text(encoding="utf-8")
        self.assertIn('carrier_callback_veto=lambda reply: _identity_carrier_veto(\n'
                      '                reply, gate_spoke)', source)


# ── the carrier's own words never confirm a person (review fix) ─────────


class CarrierOwnedLatch(_Base):
    def test_person_confirmed_tracks_carrier_ownership(self):
        latch = gate_judge.HumanSpeechLatch()
        self.assertFalse(latch.person_confirmed)
        latch.note_reply("I'm sorry, this person is not available.", machine_match=False,
                         source=gate_judge.SPOKE_SOURCE_CONSENT)
        latch.note_carrier_reply(person_before=False)
        self.assertTrue(latch.confirmed and latch.spoke)
        self.assertFalse(latch.person_confirmed)
        self.assertEqual(latch.source, gate_judge.SPOKE_SOURCE_CONSENT)
        # A later accepted non-carrier reply is a person again.
        latch.note_reply("Hello?", machine_match=False, source=gate_judge.SPOKE_SOURCE_CONSENT)
        self.assertTrue(latch.person_confirmed)
        # A person already confirmed stays confirmed.
        latch.note_carrier_reply(person_before=True)
        self.assertTrue(latch.person_confirmed)

    def test_nothing_latched_means_nothing_to_own(self):
        latch = gate_judge.HumanSpeechLatch()
        latch.note_carrier_reply(person_before=False)
        self.assertFalse(latch.confirmed or latch.person_confirmed or latch.spoke)
        latch.note_skipped("x", machine_match=False)
        latch.note_carrier_reply(person_before=False)
        self.assertFalse(latch.confirmed)
        self.assertTrue(latch.spoke)

    def test_identity_veto_owns_the_latch_only_when_vetoed(self):
        carrier = "I'm sorry, this person is not available."
        for env, text, owned in ((ON, carrier, True), ({}, carrier, False),
                                 ({MASTER: "off", FLAG: "on"}, carrier, False),
                                 (ON, "She is in a meeting, call after six.", False)):
            latch = gate_judge.HumanSpeechLatch()
            latch.note_reply(text, machine_match=False, source=gate_judge.SPOKE_SOURCE_IDENTITY)
            with mock.patch.dict(os.environ, env, clear=False):
                vetoed = agent_mod._identity_carrier_veto(text, latch)
            self.assertEqual(vetoed, owned, (env, text))
            self.assertEqual(latch.person_confirmed, not owned, (env, text))
            self.assertTrue(latch.confirmed)


#: Two carrier messages: one after the consent line, one after the re-ask.
def _two_carrier_fixture(first, second):
    return _fixture("two_carrier", speech=(
        (12000, 13800, 14100, 14200, first),
        (24000, 25800, 26100, 26200, second),
    ))


class ReplayCarrierAcrossAttempts(_ReplayBase):
    BUSY_TWICE = {
        "consent": [(gr.judge_json("not_now_busy", "this person is not available",
                                   callback=_BUSY_CB), 800)],
        "consent_retry": [(gr.judge_json("not_now_busy", "This person is not available",
                                         callback=_BUSY_CB), 800)],
    }

    def test_the_veto_stays_armed_for_the_carriers_next_words(self):
        fixture = _two_carrier_fixture(
            "I'm sorry, this person is not available.", "This person is not available.")
        client = _CallbackClient()
        result, systems = _run(fixture, self.BUSY_TWICE, ON, callback_client=client)
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        self.assertEqual(_decisions(result), [("llm.unclear", "carrier_callback_veto")] * 2)
        self.assertEqual(systems, [gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER] * 2)
        self.assertEqual((client.propose_calls, client.confirm_calls), ([], []))
        self.assertIsNone(result.callback_end)
        self.assertNotIn("callback", result.spoken_kinds())
        self.assertTrue(result.glue.spoke.confirmed)
        self.assertFalse(result.glue.spoke.person_confirmed)
        self.assertEqual(result.leaked_text_in_logs(), [])
        # Baseline: the first busy verdict schedules; the re-ask never happens.
        base = self.assert_off_equivalence(fixture, self.BUSY_TWICE)
        self.assertEqual(base["decision"], phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(len(base["systems"]), 1)

    def test_a_person_after_the_carrier_keeps_the_callback(self):
        fixture = _two_carrier_fixture(
            "I'm sorry, this person is not available.",
            "Sorry, I'm busy right now, call me tomorrow evening.")
        responses = {
            "consent": self.BUSY_TWICE["consent"],
            "consent_retry": [(gr.judge_json(
                "not_now_busy", "I'm busy right now, call me tomorrow evening",
                callback=_BUSY_CB), 800)],
        }
        client = _CallbackClient()
        result, _ = _run(fixture, responses, ON, callback_client=client)
        self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertEqual(_decisions(result)[:2], [("llm.unclear", "carrier_callback_veto"),
                                                  ("llm.not_now_busy", None)])
        self.assertIsNotNone(result.callback_end)
        self.assertTrue(result.glue.spoke.person_confirmed)

    def test_identity_judged_carrier_keeps_the_consent_veto_armed(self):
        # The identity judge reads the carrier as unclear (not busy); its words
        # still latch, but as the carrier's, so the consent busy is vetoed.
        fixture = _fixture("identity_then_consent_carrier", identity=(0, 900, 2500), speech=(
            (2700, 4400, 4700, 4800, "I'm sorry, this person is not available."),
            (12000, 13800, 14100, 14200, "This person is not available."),
        ))
        responses = {
            "identity": [(gr.judge_json("unclear", "this person is not available"), 700)],
            "consent": [(gr.judge_json("not_now_busy", "This person is not available",
                                       callback=_BUSY_CB), 800)],
            "consent_retry": [(gr.judge_json("unclear", ""), 500)],
        }
        result, _ = _run(fixture, responses, ON)
        self.assertNotEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)
        self.assertIn(("llm.unclear", "carrier_callback_veto"), _decisions(result))
        base, _ = _run(fixture, responses, {})
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_legacy_mode_vetoes_both_attempts(self):
        fixture = _two_carrier_fixture(LEGACY_CARRIER, LEGACY_CARRIER)
        result, systems = _run(fixture, {}, ON, mode="legacy")
        self.assertEqual(systems, [])
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        self.assertEqual(len(result.logs_of("phone_carrier_callback_veto", "legacy")), 2)
        base = self.assert_off_equivalence(fixture, {}, mode="legacy")
        self.assertEqual(base["decision"], phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_legacy_mode_a_person_after_the_carrier_keeps_the_callback(self):
        fixture = _two_carrier_fixture(LEGACY_CARRIER, "I am busy right now, call me later.")
        result, _ = _run(fixture, {}, ON, mode="legacy")
        self.assertEqual(result.decision, phone.CLASSIFY_CALLBACK_REQUESTED)



# ── self-review fixes ────────────────────────────────────────────────────


class IdentityCarrierAnyVerdict(GateIdentityRoute):
    """The legacy identity reader asks the carrier predicate whatever its verdict.

    Fix: the predicate was asked only on an ``unavailable`` verdict, so a
    carrier message the identity model read as ``unclear`` (or ``self``)
    confirmed a PERSON and disarmed the consent veto for the carrier's next
    words.
    """

    async def _run_first(self, verdict, env, text="I'm sorry, this person is not available."):
        h = _GateHarness(replies=[text, "Yes."], verdicts=[verdict])
        latch = gate_judge.HumanSpeechLatch()
        latch.note_reply(text, machine_match=False, source=gate_judge.SPOKE_SOURCE_IDENTITY)
        with mock.patch.object(phone, "_log") as log:
            result = await self._gate(h, env, latch=latch)
        vetoes = [c for c in log.info.call_args_list
                  if c.kwargs.get("error_type") == "phone_carrier_callback_veto"]
        return h, latch, result, vetoes

    async def test_unclear_or_self_on_carrier_words_still_owns_the_latch_when_on(self):
        for verdict in ("unclear", "self"):
            h, latch, result, vetoes = await self._run_first(verdict, ON)
            self.assertTrue(latch.confirmed, verdict)
            self.assertFalse(latch.person_confirmed, verdict)
            # Routing is the identity verdict's own: consent is asked.
            self.assertIn(phone.PHONE_DISCLOSURE_CONTINUATION_TEXT, h.spoken)
            self.assertEqual(result.outcome, phone.CLASSIFY_HUMAN)
            # Nothing was re-routed, so no veto is logged.
            self.assertEqual(vetoes, [], verdict)

    async def test_the_identity_veto_line_is_logged_once_on_unavailable_only(self):
        _h, latch, _result, vetoes = await self._run_first("unavailable", ON)
        self.assertFalse(latch.person_confirmed)
        self.assertEqual([c.kwargs for c in vetoes],
                         [{"error_type": "phone_carrier_callback_veto",
                           "error_category": "identity_legacy"}])

    async def test_off_states_and_human_words_confirm_a_person(self):
        for env in OFF_STATES:
            _h, latch, _r, vetoes = await self._run_first("unclear", env)
            self.assertTrue(latch.person_confirmed, env)
            self.assertEqual(vetoes, [], env)
        _h, latch, _r, _v = await self._run_first(
            "unclear", ON, text="Sorry, I'm not available right now.")
        self.assertTrue(latch.person_confirmed)


class VetoLogAccuracy(_ReplayBase):
    """A veto line counts only a reading that routed the call (review fix)."""

    BUSY = ReplayConsent.BUSY

    def test_an_acting_judge_veto_logs_no_legacy_veto_line(self):
        # The legacy pre-read of the consent reply (kept for shadow/legacy
        # mode) used to log a "legacy" veto although the acting judge decided.
        fixture = _carrier_fixture(LEGACY_CARRIER)
        result, _ = _run(fixture, self.BUSY, ON)
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        self.assertEqual(_decisions(result), [("llm.unclear", "carrier_callback_veto")])
        self.assertEqual(result.logs_of("phone_carrier_callback_veto"), [])
        base, _ = _run(fixture, self.BUSY, {})
        self.assertEqual(base.decision, phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_the_judge_fallback_logs_one_legacy_veto(self):
        fixture = _carrier_fixture(LEGACY_CARRIER)
        result, _ = _run(fixture, {"consent": [(gr.JUDGE_TIMEOUT, 0)]}, ON)
        self.assertEqual(result.decision, phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)
        self.assertEqual(len(result.logs_of("phone_carrier_callback_veto", "legacy")), 1)

    def test_legacy_mode_still_logs_each_veto(self):
        fixture = _carrier_fixture(LEGACY_CARRIER)
        result, _ = _run(fixture, {}, ON, mode="legacy")
        self.assertEqual(len(result.logs_of("phone_carrier_callback_veto", "legacy")), 1)

    def test_classifier_log_switch_changes_only_the_log(self):
        with _env(ON), mock.patch.object(agent_mod, "_log") as log:
            self.assertIsNone(agent_mod.classify_answer_text(
                LEGACY_CARRIER, carrier_veto_log=False))
        self.assertEqual([c for c in log.info.call_args_list
                          if c.kwargs.get("error_type") == "phone_carrier_callback_veto"], [])


class FallbackPromptVersion(_ReplayBase):
    """The fallback decision line names the prompt that was sent (review fix)."""

    def _schemas(self, env):
        fixture = _carrier_fixture(LEGACY_CARRIER)
        result, systems = _run(fixture, {"consent": [(gr.JUDGE_TIMEOUT, 0)]}, env)
        lines = [r.fields.get("schema") for r in result.logs_of("phone_gate_decision")
                 if (r.error_category or "").startswith("legacy_fallback")]
        self.assertTrue(lines)
        return lines, systems

    def test_on_fallback_line_carries_the_carrier_prompt_version(self):
        lines, systems = self._schemas(ON)
        self.assertEqual(systems, [gate_judge._JUDGE_SYSTEM_PROMPT_CARRIER])
        for schema in lines:
            self.assertTrue(schema.startswith(f"pv:{gate_judge.PROMPT_VERSION_CARRIER}_"),
                            schema)

    def test_off_fallback_line_keeps_the_baseline_version(self):
        for env in OFF_STATES:
            lines, _ = self._schemas(env)
            for schema in lines:
                self.assertTrue(schema.startswith(f"pv:{gate_judge.PROMPT_VERSION}_"),
                                (env, schema))


if __name__ == "__main__":
    unittest.main()
