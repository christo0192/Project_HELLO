"""Test-only, offline transport for the real PHONE gate and coordinator.

The SDK event schedule and consent are explicit synthetic controls. No claim
about historical consent, audio delivery or real-model quality follows from it.
Importing this module does not install the test SDK or import production code.
"""
from __future__ import annotations

import asyncio
from contextlib import ExitStack
from dataclasses import asdict
import hashlib
import json
import os
import random
import sys
import types
from unittest.mock import AsyncMock, MagicMock, patch


def speaker_factory_fingerprint(agent_mod):
    """Capture production construction kwargs offline, without a provider client.

    This is the harness process configuration, never a deployment assertion.
    Only an allowlist of non-secret settings is returned.
    """
    from urllib.parse import urlsplit
    captured = {}

    def factory(sdk):
        def construct(**kwargs):
            captured.update(sdk=sdk, **kwargs)
            return object()
        return construct

    import livekit.plugins as plugins
    google = types.SimpleNamespace(LLM=factory("google"))
    with patch.object(agent_mod.openai, "LLM", factory("openai")), \
            patch.object(plugins, "google", google, create=True), \
            patch.dict(sys.modules, {"livekit.plugins.google": google}):
        agent_mod._build_phone_interviewer_llm()
    base = captured.get("base_url")
    settings = {"sdk": captured.get("sdk"), "model": captured.get("model"),
                "temperature": captured.get("temperature"),
                "reasoning_effort": captured.get("reasoning_effort"),
                "thinking_config": captured.get("thinking_config"),
                "endpoint_host": urlsplit(base).hostname if isinstance(base, str) else None,
                "source": "production_factory_offline_capture", "deployment_verified": False}
    settings["sha256"] = hashlib.sha256(json.dumps(settings, sort_keys=True).encode()).hexdigest()
    return settings


FAILURES = ("none", "empty_generation", "output_failure", "disconnect",
            "cas_failure", "gate_declined", "gate_machine", "gate_unavailable",
            "stream_tail_veto", "duplicate_delivery", "stale_delivery")


def bind_agent_transport(agent, client, session):
    """Route tool-owned API and fixed speech through the same strict evidence."""
    agent._client = client
    async def tool_say(text):
        speech = session.say(text)
        await speech.wait_for_playout()
    agent._say = tool_say


def strict_client_class(helpers, phone):
    """A narrow fake API, with ordered CAS and a separate in-memory ledger."""
    class StrictClient:
        def __init__(self, call, state, failure="none"):
            self.call, self.state, self.failure = call, state, failure
            self.cursor = 0
            self.seen = {}
            self.boundaries = []
            self.calls = []
            self.items = []
            self.bookings = {}
            self.proposals = {}
            self.started = False
            self.completed = False
            self.violations = []

        def __getattr__(self, name):
            if name.startswith("_"):
                raise AttributeError(name)
            self.violations.append(name)
            raise AssertionError("unauthorized fake endpoint")

        async def post_event(self, attempt_id, event_type, **kwargs):
            allowed = {"call.answered", "classify.human", "classify.machine",
                       "disclosure.delivered", "assessment.completed",
                       "candidate.opted_out", "candidate.callback_requested",
                       "candidate.deferred_pre_disclosure", "assessment.halted",
                       "candidate.ended", "call.disconnected", "disclosure.refused",
                       "callback.deferred_in_call", "candidate.opt_out"}
            if event_type not in allowed:
                self.violations.append("post_event:" + event_type)
                raise AssertionError("unauthorized fake event")
            self.calls.append({"event": event_type, "arguments": kwargs})
            return phone.PhoneApiOutcome(True, "applied")

        async def start_assessment(self, attempt_id, session_id):
            if "disclosure.delivered" not in [c["event"] for c in self.calls]:
                raise AssertionError("assessment before consent")
            self.started = True
            return self.state

        async def consent_and_start_assessment(self, attempt_id, session_id, epoch):
            await self.post_event(attempt_id, "classify.human")
            await self.post_event(attempt_id, "disclosure.delivered", session_id=session_id)
            self.started = True
            return self.state

        async def commit_gate_turns(self, *args, **kwargs):
            return phone.PhoneApiOutcome(True, "applied")

        async def commit_boundary(self, session_id, question_key, expected_index,
                                  source_event_id, turns, covered_question_keys=None,
                                  disposition=None):
            row = {"question_key": question_key, "expected_index": expected_index,
                   "source_event_id": source_event_id, "turns": list(turns),
                   "covered_question_keys": list(covered_question_keys or []),
                   "disposition": disposition}
            if source_event_id in self.seen:
                if self.seen[source_event_id] != row:
                    self.violations.append("conflicting_duplicate_cas")
                    raise AssertionError("conflicting duplicate CAS")
                result = phone.PhoneApiOutcome(True, "applied", duplicate=True)
                result.cursor = self.cursor
                return result
            if (not self.started or expected_index != self.cursor
                    or self.cursor >= len(self.call.questions)
                    or question_key != self.call.questions[self.cursor].key):
                self.violations.append("wrong_key_cas")
                raise AssertionError("unordered CAS or wrong question ownership")
            covered = row["covered_question_keys"]
            expected = [q.key for q in self.call.questions[self.cursor + 1:self.cursor + 1 + len(covered)]]
            if covered != expected:
                raise AssertionError("unordered covered keys")
            if self.failure == "cas_failure":
                return phone.PhoneApiOutcome(False, "unavailable")
            self.seen[source_event_id] = row
            self.boundaries.append(row)
            self.cursor += 1 + len(covered)
            result = phone.PhoneApiOutcome(True, "applied")
            result.cursor = self.cursor
            return result

        async def commit_item_turn(self, session_id, speaker, text, source_item_id,
                                   turn_started_at_ms=None, *, is_gate=False):
            row = {"speaker": speaker, "text": text, "source_item_id": source_item_id,
                   "is_gate": is_gate}
            previous = next((i for i in self.items if i["source_item_id"] == source_item_id), None)
            if previous and previous != row:
                raise AssertionError("conflicting duplicate transcript item")
            if not previous:
                self.items.append(row)
            return phone.PhoneApiOutcome(True, "applied", duplicate=bool(previous))

        async def complete_assessment(self, attempt_id, session_id, metrics=None):
            if self.cursor != len(self.call.questions):
                raise AssertionError("completion before plan exhaustion")
            self.completed = True
            return phone.PhoneApiOutcome(True, phone.ASSESSMENT_SCORED_STATUS)

        async def record_probe(self, *args, **kwargs):
            return phone.PhoneApiOutcome(True, "probe_recorded")

        async def propose_callback(self, attempt_id, starts_at):
            # No oracle is supplied by ordinary corpus runs: never invent a booking.
            if starts_at in self.proposals:
                self.bookings[starts_at] = "proposed"
                return phone.PhoneApiOutcome(True, "proposal_valid"), phone.CallbackProposal(self.proposals[starts_at])
            return phone.PhoneApiOutcome(False, "window_closed"), None

        async def confirm_callback(self, attempt_id, starts_at):
            if starts_at not in self.bookings:
                return phone.PhoneApiOutcome(False, "proposal_missing")
            if self.failure == "booking_failure":
                return phone.PhoneApiOutcome(False, "window_closed")
            self.bookings[starts_at] = "confirmed"
            return phone.PhoneApiOutcome(True, "ok")

        async def post_observability(self, session_id, metrics):
            return phone.PhoneApiOutcome(True, "applied")

    return StrictClient


async def execute(call, *, variant, seed, failure="none", persona="source"):
    from tools import m036_phone_simulator as sim
    if failure not in FAILURES or persona not in {"source", "repeat", "questions", "decline", "callback", "withdrawal"}:
        raise ValueError("unsupported failure or persona")
    if variant not in {"off", "on"}:
        raise ValueError("invalid profile")
    if str(sim.VOICE_ROOT) not in sys.path:
        sys.path.insert(0, str(sim.VOICE_ROOT))
    # Only this deterministic entry imports the SDK-stubbing helpers.
    from tests import test_phone_gate as helpers
    import agent as agent_mod
    import phone
    before_tasks = set(asyncio.all_tasks())
    trace, prompts, chunks = [], [], []
    hooks = None
    agent = None
    failure_type = None
    failure_site = []
    outcome = "bounded_incomplete"
    natural_cleanup = False
    speaker_settings = None
    candidate = sim.CandidateModel(call)
    rng = random.Random(seed)
    state = helpers._default_state(name="", questions=[asdict(q) for q in call.questions])
    state.resume_facts = {}
    client = strict_client_class(helpers, phone)(call, state, failure)
    history = []
    generated = {"text": ""}

    class Transport(helpers._FakePhoneSession):
        def __init__(self):
            super().__init__()
            self.say_calls = []

        def say(self, text, **kwargs):
            self.spoken.append(text)
            self.say_calls.append({"text": text, **kwargs})
            trace.append({"kind": "fixed_copy", "text": text,
                          "delivery": "synthetic_playout", "events": ["first_frame", "output_start", "playout_end"]})
            history.append({"role": "assistant", "content": text})
            return helpers._FakeSpeech()

        def generate_reply(self, instructions=None, **kwargs):
            self.instructions.append(str(instructions or ""))
            # Recovery generators are visible; never fabricate heard audio.
            trace.append({"kind": "recovery_requested", "delivery": "not_driven"})
            return helpers._FakeSpeech()

    async def settle(predicate, limit=250):
        for _ in range(limit):
            if predicate():
                return True
            await asyncio.sleep(0)
        return bool(predicate())

    with ExitStack() as stack:
        stack.enter_context(sim.network_forbidden())
        stack.enter_context(patch.dict(os.environ, sim.profile_environment(variant), clear=True))
        stack.enter_context(patch.object(agent_mod, "_log", MagicMock()))
        stack.enter_context(patch.object(phone, "_log", MagicMock()))
        stack.enter_context(patch.object(agent_mod, "_delete_livekit_room", new=AsyncMock()))
        stack.enter_context(patch.object(helpers, "_InertSession", Transport))
        # This full-conversation driver has no candidate post-goodbye audio.
        # Timing qualification uses the independent virtual-clock bank.
        stack.enter_context(patch.object(phone, "PHONE_CLOSE_TAIL_GRACE_SEC", 0.0))
        try:
            speaker_settings = speaker_factory_fingerprint(agent_mod)
            async def gate_say(text):
                trace.append({"kind": "gate_fixed_copy", "text": text,
                              "delivery": "synthetic_playout", "events": ["first_frame", "output_start", "playout_end"]})
                history.append({"role": "assistant", "content": text})

            async def classify():
                if failure == "gate_unavailable":
                    raise RuntimeError("synthetic classifier failure")
                answer = "No, I do not want to continue." if failure == "gate_declined" else "Yes, that's fine."
                trace.append({"kind": "gate_candidate", "text": answer,
                              "source_turn_ids": [], "provenance": "synthetic_consent_control"})
                history.append({"role": "user", "content": answer})
                return phone.CLASSIFY_MACHINE if failure == "gate_machine" else (
                    agent_mod.classify_answer_text(answer) or phone.CLASSIFY_DEFERRED_PRE_DISCLOSURE)

            ctx = helpers.FakeCtx(helpers._PHONE_ROOM, participants=[helpers._participant()])
            gate = await phone.run_phone_gate(
                attempt_id=helpers._ATTEMPT_ID, client=client,
                wait_for_participant=AsyncMock(return_value=next(iter(ctx.room.remote_participants.values()))),
                classify=classify, say=gate_say, session_id=helpers._SESSION_ID,
                epoch=helpers._EPOCH, start_recording=AsyncMock(),
            )
            trace.append({"kind": "gate_outcome", "outcome": gate.outcome,
                          "assessment_allowed": gate.assessment_allowed})
            if not gate.assessment_allowed:
                outcome = "gate_terminal"
                natural_cleanup = True
            else:
                await client.start_assessment(helpers._ATTEMPT_ID, helpers._SESSION_ID)
                agent, session, state, client, hooks = await helpers._make_native_coordinator(
                    turn_mode="toolless", state=state, client=client, coverage_judge_enabled=False)
                session._install_agent(agent)
                # The helper gives the agent its own permissive fake by default.
                # Both coordinator and tool callbacks must share THIS ledger.
                bind_agent_transport(agent, client, session)
                system = agent_mod._phone_instructions_text(state)
                agent._system_instructions = system
                agent.instructions = system
                await settle(lambda: getattr(agent, "_native_preloop_done", asyncio.Event()).is_set())
                if not agent._native_preloop_done.is_set():
                    raise RuntimeError("preloop did not settle")
                # No source/audio anchor is available in this text driver.
                # Avoid persisting the helper's host-wall-time fallback as
                # historical timing; the independent timing bank owns clocks.
                hooks["latest_assistant_anchor"][0] = None
                # The prompt assembler's system and actual temporary developer
                # context are captured at the base-LLM boundary, after guards.
                async def fake_stream(self, chat_ctx, tools, model_settings):
                    messages = json.loads(json.dumps(chat_ctx.items))
                    prompts.append({"system": system, "messages": messages,
                                    "objective": self._generation_objective,
                                    "phase": self._generation_phase,
                                    "settings": {"adapter": "deterministic", "seed": seed,
                                                 "provider": None, "temperature": None, "reasoning": None}})
                    text = generated["text"]
                    pos = 0
                    while pos < len(text):
                        width = rng.randint(5, 19)
                        yield text[pos:pos + width]
                        pos += width
                        await asyncio.sleep(0)

                stack.enter_context(patch.object(type(agent).__mro__[1], "llm_node", fake_stream, create=True))
                seen_keys = set()
                persona_used = False
                for iteration in range(len(call.questions) * 5 + 16):
                    if hooks["task"].done() or agent._native_finished.is_set():
                        break
                    key = call.questions[client.cursor].key if client.cursor < len(call.questions) else None
                    snapshot = dict(agent._endpointing_reply_snapshot)
                    phase = snapshot.get("phase")
                    if failure == "disconnect" and iteration == 0:
                        hooks["close_event"].set()
                        break
                    if key is None:
                        reply = sim.CandidateReply("No, that's all, thanks.", (), "synthetic_qna_decline_control")
                    elif persona != "source" and not persona_used:
                        persona_used = True
                        text = {"repeat": "Could you repeat the question?", "questions": "What are the work timings?",
                                "decline": "I prefer not to answer that question.", "callback": "Please call me back later.",
                                "withdrawal": "Please stop calling me. I want to withdraw."}[persona]
                        reply = sim.CandidateReply(text, (), "labelled_persona_control")
                    else:
                        question = call.questions[client.cursor]
                        # Objective identity, not a paraphrase's surface bytes,
                        # decides whether evidence for this question may be used.
                        planned = state.question_at(client.cursor).spoken_text
                        is_probe = phase not in {"screening", None} or (
                            snapshot.get("objective") not in {None, planned})
                        reply = candidate.answer(key, question.text, probe=is_probe)
                        if key in seen_keys and not is_probe:
                            reply = sim.CandidateReply(sim.UNKNOWN_REPLY, (), "unknown_exhausted_source")
                        if reply.source_turn_ids:
                            seen_keys.add(key)
                    old_cursor = client.cursor
                    trace.append({"kind": "candidate", "question_key": key, "phase": phase, **asdict(reply),
                                  "source_fragments": [asdict(f) for f in call.facts if f.turn_id in reply.source_turn_ids],
                                  "timing_provenance": "aggregated_per_objective_not_historical_turn_timing"})
                    history.append({"role": "user", "content": reply.text})
                    turn_ctx = types.SimpleNamespace(items=[{"role": "system", "content": system}, *history])
                    try:
                        await hooks["on_native_turn"](reply.text, types.SimpleNamespace(text_content=reply.text), turn_ctx)
                    except sys.modules["livekit.agents"].StopResponse:
                        trace.append({"kind": "suppressed_final", "question_key": key})
                        await settle(lambda: hooks["task"].done() or agent._native_finished.is_set(), 20)
                        continue
                    snapshot = dict(agent._endpointing_reply_snapshot)
                    objective = agent._generation_objective
                    generated["text"] = snapshot.get("fallback_without_prefix") or snapshot.get("fallback") or objective or "Understood."
                    if failure == "empty_generation" and iteration == 0:
                        generated["text"] = ""
                    if failure == "stream_tail_veto" and iteration == 0:
                        generated["text"] += " Goodbye."
                    hooks["speech_sequence"][0] += 1
                    seq = hooks["speech_sequence"][0]
                    hooks["reply_handle"][0] = helpers._FakeSpeech()
                    hooks["reply_started"].set()
                    hooks["assistant_delivery_complete"].clear()
                    emitted = []
                    async for chunk in agent.llm_node(turn_ctx, [], types.SimpleNamespace()):
                        value = chunk if isinstance(chunk, str) else getattr(getattr(chunk, "delta", None), "content", "")
                        if value:
                            emitted.append(value)
                            if failure != "output_failure":
                                hooks["speech_first_audio"].set()
                    spoken = "".join(emitted)
                    chunks.append(emitted)
                    delivered = bool(spoken) and failure != "output_failure"
                    trace.append({"kind": "assistant", "text": spoken, "question_key": key,
                                  "objective": objective, "phase": snapshot.get("phase"),
                                  "delivery": "synthetic_playout" if delivered else "undelivered",
                                  "sequence": seq, "events": ["first_frame", "output_start", "playout_end"] if delivered else []})
                    if delivered:
                        history.append({"role": "assistant", "content": spoken})
                        hooks["latest_assistant"][0] = spoken
                        hooks["latest_assistant_anchor"][0] = None
                        hooks["assistant_delivery_complete"].set()
                        await agent._on_reply_delivered(False, seq)
                        if failure == "duplicate_delivery":
                            await agent._on_reply_delivered(False, seq)
                        if failure == "stale_delivery":
                            await agent._on_reply_delivered(True, max(0, seq - 1))
                    else:
                        # Named transport failure, without imaginary goodbye.
                        hooks["close_event"].set()
                        outcome = "undelivered_generation" if not spoken else "output_failure"
                        break
                    await settle(lambda: client.cursor != old_cursor or hooks["task"].done() or agent._native_finished.is_set(), 50)
                if not agent._native_finished.is_set() and not hooks["task"].done() and not hooks["close_event"].is_set():
                    hooks["close_event"].set()
                    outcome = "turn_budget_exhausted"
                await asyncio.wait_for(asyncio.shield(hooks["task"]), timeout=3)
                natural_cleanup = True
                terminal = agent._native_terminal_reason.get("reason")
                if outcome == "bounded_incomplete":
                    outcome = "completed" if client.completed else "terminal:" + str(terminal)
        except Exception as exc:
            import traceback
            failure_type = type(exc).__name__
            failure_site = [{"function": frame.name, "line": frame.lineno}
                            for frame in traceback.extract_tb(exc.__traceback__)]
            outcome = "failed"
        finally:
            if hooks is not None:
                if not hooks["task"].done():
                    hooks["task"].cancel()
                await asyncio.gather(hooks["task"], return_exceptions=True)
                hooks["log_patch"].stop()
            remaining = [t for t in asyncio.all_tasks() if t not in before_tasks and not t.done()]
            for task in remaining:
                task.cancel()
            if remaining:
                await asyncio.gather(*remaining, return_exceptions=True)
            # The helper's global registry must not retain entire source calls.
            helpers._FakePhoneSession.instances.clear()
    live_tasks = sum(t not in before_tasks and not t.done() for t in asyncio.all_tasks())
    delivered_text = [r["text"] for r in trace if r.get("delivery") == "synthetic_playout"]
    goodbye = any(phone.phone_closing_goodbye_shape(t) for t in delivered_text)
    supplied = {i for r in trace if r["kind"] == "candidate" for i in r["source_turn_ids"]}
    assigned = {f.turn_id for f in call.facts if f.question_key and not f.gate and f.text.strip()}
    persisted = "\n".join(t.get("text", "") for b in client.boundaries for t in b["turns"] if t.get("speaker") == "candidate")
    supplied_missing = [f.turn_id for f in call.facts if f.turn_id in supplied and f.text not in persisted]
    counters = {name: dict(getattr(agent, name, {})) for name in (
        "_continuation_counts", "_conflict_reask_counts") } if agent else {}
    return {"source_id": call.source_id, "source_sha256": call.source_sha256,
            "variant": variant, "seed": seed, "adapter": "deterministic", "failure_injection": failure,
            "speaker_factory": speaker_settings,
            "persona": persona, "outcome": outcome, "failure_type": failure_type, "failure_site": failure_site,
            "trace": trace, "prompt_snapshots": prompts, "streamed_chunks": chunks,
            "boundaries": client.boundaries, "api_events": client.calls, "cursor": client.cursor,
            "question_count": len(call.questions), "cas_count": len(client.boundaries),
            "live_tasks": live_tasks, "cleanup_cancelled_tasks": len(remaining),
            "natural_cleanup": natural_cleanup, "goodbye_delivered": goodbye,
            "full_session": natural_cleanup and not failure_type and outcome == "completed" and goodbye,
            "bounded_terminal": natural_cleanup and not failure_type and outcome != "completed",
            "counters": counters, "api_violations": client.violations,
            "facts": {"assigned": len(assigned), "supplied": len(supplied),
                      "unconsumed_turn_ids": sorted(assigned - supplied),
                      "supplied_not_persisted_turn_ids": supplied_missing},
            "terminal_reason": agent._native_terminal_reason.get("reason") if agent else None,
            "profile": {"PHONE_M036_BUNDLE": variant, "PHONE_M036_SIMULATION": "off"},
            "strict_agent_client_bound": bool(agent is not None and agent._client is client),
            "limitations": ["gate consent and Q&A decline are labelled synthetic controls, not historical grants",
                "native coordinator helper reconstructs the gate handoff; outer worker/SDK lifecycle not qualified",
                "synthetic SDK delivery proxy; no provider/audio/timing qualification",
                "coverage judge disabled; Q&A uses production fallback; full release prerequisites absent",
                "same-key source fragments are aggregated in original order; historical correction timing not replayed",
                "ON profile currently sets master only; absent release child flags are not qualified",
                "no blind judges, teacher-forced provider draws or non-writing scoring completed",
                "post-goodbye transport tail grace omitted in conversation driver; separate timing bank owns clocks",
                *call.limitations]}
