"""M036 S12: full phone conversations on the REAL livekit-agents 1.6.4 SDK.

Runs the production ``agent._run_phone_session`` (gate, consent, native
coordinator, production event handlers, persistence, Q&A, closing) on a real
AgentSession with in-memory audio, room and worker API. CI runs this with
``M036_SIMULATOR_SDK_REQUIRED=1`` in the requirements.txt venv; a skip is a
failure there. Synthetic data only; no network (a guard enforces it).
"""
from __future__ import annotations

import asyncio
import json
import os
import unittest
from unittest.mock import patch

_REQUIRED = os.environ.get("M036_SIMULATOR_SDK_REQUIRED") == "1"


def _real_sdk() -> bool:
    try:
        import livekit.agents as agents  # noqa: PLC0415
        import httpx  # noqa: F401,PLC0415
    except Exception:  # noqa: BLE001
        return False
    return getattr(agents, "__version__", None) == "1.6.4"


def setUpModule():  # noqa: N802
    if not _real_sdk():
        if _REQUIRED:
            raise RuntimeError("M036_SIMULATOR_SDK_REQUIRED=1 but livekit-agents 1.6.4 is not importable")
        raise unittest.SkipTest("real livekit-agents SDK not installed (bare-python CI step)")
    try:
        import zoneinfo  # noqa: PLC0415
        zoneinfo.ZoneInfo("Asia/Kolkata")
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError("time zone data required for the phone lane") from exc


SPEED = 20.0
SCENARIO_SPEED = 8.0
SECRET = "sk-m036-test-secret-value-0123456789"


def _env(arm="off", **extra):
    from tools import m036_phone_simulator as sim
    env = sim.profile_environment(arm)
    env.update(extra)
    return env


def _call(answers=None):
    from tools import m036_phone_simulator as sim
    from tools import m036_simulator_scenarios as bank
    return bank.fixture(bank.Scenario("sdk-test", answers or (("q1", bank.A1, False), ("q2", bank.A2, False))))


class _Base(unittest.TestCase):
    def run_call(self, call=None, *, arm="off", env_extra=None, **kwargs):
        from tools import m036_simulator_session as session
        with patch.dict(os.environ, _env(arm, **(env_extra or {})), clear=True):
            return asyncio.run(session.run_call(call or _call(), variant=arm, seed=17, speed=SPEED,
                                                max_wall_sec=600.0, **kwargs))

    def run_scenario(self, name, arm="off"):
        from tools import m036_simulator_scenarios as bank
        with patch.dict(os.environ, _env(arm), clear=True):
            return asyncio.run(bank.run_scenario(name, variant=arm, seed=17, speed=SCENARIO_SPEED))


class TestFullConversation(_Base):
    def test_production_session_completes_with_ordered_cas_persistence_and_played_goodbye(self):
        result = self.run_call()
        self.assertEqual(result["outcome"], "completed", result.get("error"))
        audit = result["audit"]
        self.assertTrue(audit["plan_exhausted"])
        self.assertTrue(audit["evidence_complete"], audit)
        self.assertTrue(audit["goodbye_delivered"])
        self.assertEqual([b["question_key"] for b in result["api"]["boundaries"]], ["q1", "q2"])
        # M036 lane E: the production worker sends its per-key disposition only
        # when the client's signature lists it (agent.py probes it). The leg
        # wrapper must expose the real signature, or every simulated boundary
        # records NULL and "mandatory answered" is unmeasurable.
        self.assertEqual([b["disposition"] for b in result["api"]["boundaries"]],
                         ["asked_answered", "asked_answered"])
        self.assertEqual(result["api"]["violations"], [])
        self.assertEqual(result["live_tasks_cancelled_at_teardown"], 0)
        events = [e["event"] for e in result["api"]["events"] if e.get("applied")]
        self.assertLess(events.index("disclosure.delivered"), events.index("assessment.completed"))
        # Real SDK delivery: every spoken line went through TTS and paced playout.
        self.assertTrue(result["tts_requests"])
        self.assertTrue(all(s["outcome"] in {"played", "interrupted"} for s in result["output_segments"]))
        self.assertEqual(result["deleted_rooms"], 1)
        # A real spy, not a hard-coded zero: the phone lane never calls the
        # browser persistence module.
        self.assertEqual(result["browser_persistence_calls"], 0)
        # Per-call Legal, consent and invite evidence on a real conversation.
        self.assertGreaterEqual(audit["legal_lines_checked"], 1)
        self.assertEqual(audit["legal_byte_mismatches"], [])
        self.assertEqual(audit["consent_reply_kind"], "affirmative")
        self.assertFalse(audit["false_consent"])
        self.assertTrue(audit["recording_notice_before_grant"])
        self.assertTrue(audit["invite_eligible"] and audit["invite_delivered"])
        self.assertEqual(audit["claim_list_hits"], [])
        # No production client bypassed the metered transport (it would be
        # refused here and silently look like a judge-timeout fallback).
        self.assertEqual(result["network_attempts_blocked"], 0)
        # The production VAD observer (agent._observe_phone_vad) must see the
        # scripted VAD: without it every gate final is unpaired ("no_segment")
        # and the consent-grant acoustic guard refuses a real model's grant.
        counts = result["production_log_counts"]
        self.assertGreaterEqual(counts.get("voice_phone_vad_event:end_of_speech", 0), 1, counts)
        self.assertGreaterEqual(counts.get("phone_gate_final:paired", 0), 1, counts)
        self.assertNotIn("phone_gate_final:no_segment", counts)
        # The production builder's effective settings reached the request payload.
        self.assertEqual(result["speaker_settings"]["model"], "deepseek-v4-flash")
        self.assertEqual(result["speaker_settings"]["temperature"], 0.6)
        speaker = [o for o in result["provider_requests"] if o["purpose"] == "speaker"]
        self.assertTrue(speaker)
        self.assertTrue(all(o["model"] == "deepseek-v4-flash" and o["temperature"] == 0.6
                            and o["reasoning_effort"] == "none" and o["stream"] for o in speaker))
        system = [m for m in result["prompt_snapshots"][0]["messages"] if m["role"] in {"system", "developer"}]
        self.assertTrue(system and system[0]["content"])

    def test_bundle_on_keeps_a_stable_request_prefix_across_turns(self):
        """Lane H (prompt cache): with every child on, consecutive speaker
        requests of one call share their prefix up to the conversation tail.
        The static system prompt is byte-identical on every main-phase turn
        (nothing per turn, such as dated facts, name counters or a clock,
        is written into it), and everything before this turn's first per-turn
        instruction is exactly the previous request's history, so DeepSeek's
        prefix cache can serve it. The 115-call replay measured this on
        every ON pair that did not cross the context bound."""
        result = self.run_call(arm="on")
        self.assertEqual(result["outcome"], "completed", result.get("error"))
        bodies = [b["messages"] for b in result["prompt_snapshots"] if b and b.get("messages")]

        def key(m):
            return json.dumps([m.get("role"), m.get("content")], sort_keys=True)

        main = [m for m in bodies if str(m[0].get("content") or "").startswith("WHO YOU ARE")]
        self.assertGreaterEqual(len(main), 3, "need several main-phase turns")
        self.assertEqual(len({key(m[0]) for m in main}), 1, "static system prompt changed between turns")
        for m in main:
            # Per-turn guidance only at the END (the newest instruction last
            # or just before the candidate's line), never inside the history.
            late = [j for j in range(1, len(m)) if m[j].get("role") in ("system", "developer")]
            self.assertTrue(all(j >= len(m) - 3 for j in late), [(j, len(m)) for j in late])
        pairs = 0
        for prev, nxt in zip(main, main[1:]):
            cut = next((j for j in range(1, len(prev)) if prev[j].get("role") in ("system", "developer")),
                       len(prev))
            if len(nxt) < cut:
                continue  # the bounded window slid (a long call): not reached here
            pairs += 1
            self.assertEqual([key(m) for m in nxt[:cut]], [key(m) for m in prev[:cut]],
                             "a per-turn change sits inside the cacheable prefix")
        self.assertGreaterEqual(pairs, 2)

    def test_every_turn_instruction_follows_the_candidates_line_as_on_linux(self):
        """Lane H final (review finding 1): on livekit-agents 1.6.4 the user
        message is created before the turn hook adds its instruction, and
        ``ChatContext.insert`` places it by ``created_at``. On Linux (Fly, CI)
        the instruction is therefore always last. On a Windows host
        ``time.time()`` ticks every 15.6 ms, both stamps tie, and the line
        landed AFTER the instruction in about 40% of replayed requests: an
        order production never sends. The simulator must replay the
        production order."""
        result = self.run_call(arm="on")
        self.assertEqual(result["outcome"], "completed", result.get("error"))
        bodies = [b["messages"] for b in result["prompt_snapshots"] if b and b.get("messages")]
        tails = [(m[-2].get("role"), m[-1].get("role")) for m in bodies if len(m) > 2]
        self.assertTrue(tails)
        self.assertGreater(sum(t == ("user", "system") or t == ("user", "developer") for t in tails), 0, tails)
        swapped = [t for t in tails if t[1] == "user" and t[0] in ("system", "developer")]
        self.assertEqual(swapped, [], "a per-turn instruction sat before the candidate's line")

    def test_master_off_arm_keeps_off_policy_on_every_shared_state_and_isolation_passes(self):
        """Every speaker request's full policy (all instructions, per-turn ones
        included, and kwargs) on every conversation state both arms reached,
        plus settings and CAS, through the same isolation check the CLI uses
        to fail a run (the old test compared only the static prompt)."""
        from tools import m036_phone_simulator as sim
        import phone_warm_facts as warm
        rows = []
        # M036 S09 (warm factual replies, dated role facts) changes the phone
        # system prompt of EVERY call by design when ON, so the all-children
        # "on" arm cannot equal OFF policy any more. The "on" isolation check
        # therefore runs with only the two S09 switches pinned off (every
        # other declared child still on), and the full ON arm must differ from
        # OFF in the system prompt by exactly S09's blocks. The master-off arm
        # keeps EVERY declared child on, S09 included.
        s09_off = {"PHONE_WARM_FACTUAL_REPLIES": "off", "PHONE_DATED_ROLE_FACTS": "off"}
        results = {}
        for arm, extra in (("off", None), ("on", s09_off), ("master-off-children-on", None)):
            result = results[arm] = self.run_call(arm=arm, env_extra=extra)
            self.assertTrue(result["prompt_snapshots"], arm)
            rows.append({"variant": arm, "seed": 17, "source_id": "x", "scenario": None,
                         **sim.summarize_for_comparison(result)})
        full_on = self.run_call(arm="on")

        def system_text(result):
            return " | ".join(m["content"] for body in result["prompt_snapshots"]
                              for m in body["messages"] if m["role"] in {"system", "developer"}
                              and isinstance(m.get("content"), str))
        # This call has no recruiter guidance, so the interview rounds may be told.
        warm_block = warm.PHONE_WARM_FACTUAL_TEXT.replace(*warm._ROUNDS_SENTENCE).strip()
        facts_head = "Role facts for this call (mandatory"
        self.assertIn(warm_block, system_text(full_on))
        self.assertIn(facts_head, system_text(full_on))
        off_text = system_text(results["off"])
        self.assertNotIn(warm_block, off_text)
        self.assertNotIn(facts_head, off_text)
        self.assertNotEqual(sim.summarize_for_comparison(full_on)["system_prompt_digests"],
                            rows[0]["system_prompt_digests"])
        for arm in ("on", "master-off-children-on"):
            isolation = sim.isolation_check([dict(r, variant="iso") if r["variant"] == arm else r
                                             for r in rows if r["variant"] in {"off", arm}],
                                            mode="deterministic", isolation_arms=["iso"])
            self.assertEqual(isolation["status"], "PASS", (arm, isolation))
            self.assertGreaterEqual(isolation["matched_states"], 2)
            self.assertEqual(isolation["policy_mismatched_states"], 0)
            self.assertEqual(rows[0]["provider_settings_digest"],
                             next(r for r in rows if r["variant"] == arm)["provider_settings_digest"])

    def test_negative_control_prompt_change_is_reported_by_the_comparison(self):
        from tools import m036_phone_simulator as sim
        base = self.run_call()
        with sim._negative_control(True):
            mutated = self.run_call(arm="on")
        rows = []
        for arm, result in (("off", base), ("on", mutated)):
            rows.append({"variant": arm, "seed": 17, "source_id": "x", "scenario": None,
                         **sim.summarize_for_comparison(result)})
        comparison = sim.compare_arms(rows)
        self.assertEqual(comparison["prompt_differences"], 1)
        self.assertTrue(sim.control_detected(rows))

    def test_a_turn_instruction_only_change_is_reported_with_the_static_prompt_unchanged(self):
        """Review finding: per-turn developer instructions (add_turn_instruction)
        were invisible to the comparison. Change ONLY them: the static prompt
        digest stays equal, the full request digest must differ."""
        from tools import m036_phone_simulator as sim
        # Both runs use the ON arm: M036 S09 changes the static phone prompt
        # whenever it is ON, so an OFF base would differ in the static prompt
        # for that reason alone. The control is the only difference here.
        base = self.run_call(arm="on")
        with sim._negative_control("turn"):
            mutated = self.run_call(arm="on")
        suffixed = [m for body in mutated["prompt_snapshots"] for m in body["messages"]
                    if sim.NEGATIVE_CONTROL_SUFFIX.strip() in (m.get("content") or "")]
        self.assertTrue(suffixed, "the control must reach the speaker request")
        rows = [{"variant": arm, "seed": 17, "source_id": "x", "scenario": None, **sim.summarize_for_comparison(r)}
                for arm, r in (("off", base), ("on", mutated))]
        self.assertEqual(rows[0]["system_prompt_digests"], rows[1]["system_prompt_digests"])
        comparison = sim.compare_arms(rows)
        self.assertEqual((comparison["request_differences"], comparison["prompt_differences"]), (1, 1))
        # Detected on a conversation state both arms shared, not via a path change.
        self.assertTrue(sim.control_detected(rows))


class TestHostClockTies(_Base):
    """The simulator stamps chat items strictly increasing (production order
    on a coarse host clock), and restores the SDK's own stamp on exit."""

    @staticmethod
    def _turn_roles():
        from livekit.agents import llm
        base = llm.ChatContext()
        base.add_message(role="assistant", content="Question?")
        user = llm.ChatMessage(role="user", content=["Answer."])
        turn = base.copy()
        turn.add_message(role="developer", content="Per-turn guidance.")
        turn.insert(user)
        return [i.role for i in turn.items], user

    def test_an_sdk_stamp_tie_puts_the_instruction_first(self):
        from livekit.agents import llm
        base = llm.ChatContext()
        base.add_message(role="assistant", content="Question?", created_at=1000.0)
        user = llm.ChatMessage(role="user", content=["Answer."], created_at=1000.5)
        base.add_message(role="developer", content="Per-turn guidance.", created_at=1000.5)
        base.insert(user)
        self.assertEqual([i.role for i in base.items], ["assistant", "developer", "user"])

    def test_strict_item_clock_keeps_production_order_under_a_frozen_clock(self):
        from tools import m036_simulator_sdk as sdkio
        with sdkio.strict_chat_item_clock(), patch("time.time", return_value=1000.0):
            roles, user = self._turn_roles()
            from livekit.agents import llm
            stamps = [llm.ChatMessage(role="user", content=["x"]).created_at for _ in range(5)]
            call = llm.FunctionCall(call_id="c", name="n", arguments="{}")
        self.assertEqual(roles, ["assistant", "user", "developer"])
        self.assertEqual(stamps, sorted(set(stamps)))
        self.assertGreater(call.created_at, stamps[-1])
        self.assertGreaterEqual(user.created_at, 1000.0)
        # Restored: outside the context the SDK's own time.time stamp is back.
        with patch("time.time", return_value=1000.0):
            from livekit.agents import llm
            self.assertGreater(llm.ChatMessage(role="user", content=["x"]).created_at, 1_600_000_000.0)

    def test_the_session_enters_the_strict_clock(self):
        from tools import m036_simulator_sdk as sdkio
        entered = []
        real = sdkio.strict_chat_item_clock

        def spy():
            entered.append(True)
            return real()
        with patch.object(sdkio, "strict_chat_item_clock", spy):
            result = self.run_call(arm="off")
        self.assertEqual(result["outcome"], "completed", result.get("error"))
        self.assertEqual(entered, [True])


class TestProviderAdapter(_Base):
    def test_real_streamed_chunks_flow_through_guards_to_tts_with_caps_and_no_secret_leak(self):
        import httpx
        from tools.m036_simulator_provider import Journal
        import tempfile
        bodies = []

        class FakeDeepSeek(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                body = json.loads(request.content)
                bodies.append((str(request.url), request.headers.get("authorization"), body))
                if not body.get("stream"):
                    return httpx.Response(503, json={"error": {}})
                # Like a model: react, then ask the authorized objective named
                # in the newest turn instruction (system messages after the
                # first). A preemptive request carries no instruction.
                import re
                instructions = [m.get("content") or "" for m in body["messages"][1:] if m["role"] == "system"]
                found = [re.search(r"another topic: (.+?\?)", t) for t in instructions]
                found = [f.group(1) for f in found if f]
                text = "Thanks for that. " + (found[-1] if found else "")
                chunks = [text[i:i + 7] for i in range(0, len(text), 7)]
                head = {"id": "chatcmpl-m036", "object": "chat.completion.chunk", "created": 0,
                        "model": body["model"]}
                payload = "".join(
                    "data: " + json.dumps({**head, "choices": [{"index": 0, "delta": {"content": c}}]}) + "\n\n"
                    for c in chunks) + "data: " + json.dumps(
                    {**head, "choices": [], "usage": {"prompt_tokens": 100, "completion_tokens": 9, "total_tokens": 109}}) \
                    + "\n\ndata: [DONE]\n\n"
                return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=payload.encode())

        with tempfile.TemporaryDirectory() as temp:
            journal = Journal(os.path.join(temp, "j.sqlite"), run_cap=80, call_cap=60)
            result = self.run_call(upstream=FakeDeepSeek(), journal=journal,
                                   env_extra={"PHONE_LLM_API_KEY": SECRET, "DEEPSEEK_API_KEY": SECRET})
            summary = journal.summary()
        speaker = [b for b in bodies if b[2].get("stream")]
        self.assertTrue(speaker)
        url, auth, body = speaker[0]
        self.assertEqual(url, "https://api.deepseek.com/v1/chat/completions")
        self.assertEqual(auth, f"Bearer {SECRET}")
        self.assertEqual((body["model"], body["temperature"], body["reasoning_effort"]), ("deepseek-v4-flash", 0.6, "none"))
        # The streamed model text reached the production llm_node guard path:
        # it was either spoken or explicitly judged by the delivery gate.
        spoken = " ".join(r["text"] for r in result["tts_requests"])
        self.assertIn("Thanks for that.", spoken, result["production_log_counts"])
        self.assertIn("What is your notice period?", spoken)
        observations = [o for o in result["provider_requests"] if o["purpose"] == "speaker"]
        # Every speaker stream records timing, also when the SDK closes it
        # at [DONE] without draining (finalized on close, not only in finally).
        self.assertTrue(observations and all(o["total_sec"] is not None and o["timing_status"] != "PENDING"
                                             for o in observations), observations)
        measured = [o for o in observations if o["timing_status"] == "MEASURED"]
        self.assertTrue(measured and all(o["ttft_sec"] is not None for o in measured))
        self.assertEqual(summary["requests"], len(bodies))
        self.assertLessEqual(summary["requests"], 60)
        self.assertGreater(summary["prompt_tokens"], 0)
        self.assertNotIn(SECRET, json.dumps(result, default=str))

    def test_gzip_wire_bytes_are_decoded_for_ttft_and_usage_but_passed_through(self):
        """The real provider gzip-compresses; timing/usage must still be measured."""
        import gzip
        import tempfile
        import httpx
        import openai
        from tools import m036_simulator_provider as prov
        head = {"id": "x", "object": "chat.completion.chunk", "created": 0, "model": "m"}
        sse = "".join("data: " + json.dumps({**head, "choices": [{"index": 0, "delta": {"content": c}}]}) + "\n\n"
                      for c in ("Hel", "lo. ", "Yes?")) + "data: " + json.dumps(
            {**head, "choices": [], "usage": {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10}}) \
            + "\n\ndata: [DONE]\n\n"
        plain = json.dumps({"id": "y", "object": "chat.completion", "created": 0, "model": "m",
                            "choices": [{"index": 0, "finish_reason": "stop",
                                         "message": {"role": "assistant", "content": "OK"}}],
                            "usage": {"prompt_tokens": 5, "completion_tokens": 1, "total_tokens": 6}})

        class Gzip(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                body = json.loads(request.content)
                payload = sse if body.get("stream") else plain
                return httpx.Response(200, headers={"content-encoding": "gzip", "content-type":
                                                    "text/event-stream" if body.get("stream") else "application/json"},
                                      content=gzip.compress(payload.encode()))

        url = "https://api.deepseek.com/v1/chat/completions"

        async def go(journal):
            meter = prov.metered_transport(journal, "c1", {url}, transport=Gzip())
            client = openai.AsyncOpenAI(api_key="k", base_url="https://api.deepseek.com/v1", max_retries=0,
                                        http_client=httpx.AsyncClient(transport=meter))
            text = ""
            stream = await client.chat.completions.create(model="m", messages=[{"role": "user", "content": "x"}],
                                                          stream=True)
            async for chunk in stream:
                text += "".join(c.delta.content or "" for c in chunk.choices)
            reply = await client.chat.completions.create(model="m", messages=[{"role": "user", "content": "x"}])
            await client.close()
            return text, reply.choices[0].message.content, meter.observations

        with tempfile.TemporaryDirectory() as temp:
            journal = prov.Journal(os.path.join(temp, "j.sqlite"), run_cap=5, call_cap=5)
            text, reply, observations = asyncio.run(go(journal))
            summary = journal.summary()
        self.assertEqual((text, reply), ("Hello. Yes?", "OK"))  # client still decodes the untouched bytes
        streamed, judged = observations
        self.assertIsNotNone(streamed["ttft_sec"])
        self.assertIsNotNone(streamed["first_sentence_sec"])
        self.assertEqual(streamed["output_chars"], len("Hello. Yes?"))
        self.assertEqual(streamed["usage"]["prompt_tokens"], 7)
        self.assertEqual(judged["usage"]["completion_tokens"], 1)
        self.assertEqual((summary["prompt_tokens"], summary["missing_usage_requests"]), (12, 0))

    def test_per_call_cap_stops_requests_without_hanging_the_call(self):
        import httpx
        from tools.m036_simulator_provider import Journal
        import tempfile

        class Upstream(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                return httpx.Response(503, json={})

        with tempfile.TemporaryDirectory() as temp:
            journal = Journal(os.path.join(temp, "j.sqlite"), run_cap=3, call_cap=3)
            result = self.run_call(upstream=Upstream(), journal=journal)
            self.assertLessEqual(journal.summary()["requests"], 3)
        self.assertNotIn(result["outcome"], {"wall_timeout"})
        self.assertEqual(result["live_tasks_cancelled_at_teardown"], 0)
        # Review finding: refused requests left no trace. Each is now an
        # observation, the run is cap_exhausted and never a full session.
        refused = [o for o in result["provider_requests"] if o.get("status") == "cap_refused"]
        self.assertTrue(refused)
        self.assertEqual(result["cap_refused_requests"], len(refused))
        self.assertTrue(result["cap_exhausted"])
        self.assertFalse(result["full_session"])
        self.assertEqual(sum(result["cap_refused_by_purpose"].values()), len(refused))


class TestEvaluationStage(_Base):
    """Finding 8: teacher forcing, two blind passes and the scorer export run
    through the metered/journaled transport on real conversation results."""

    def test_evaluation_layers_run_on_paired_results_with_provenance_and_caps(self):
        import httpx
        import tempfile
        from pathlib import Path
        from tools import m036_simulator_eval as ev
        from tools import m036_simulator_evidence as evidence
        from tools.m036_simulator_provider import Journal
        call = _call()
        off, on = self.run_call(call, arm="off"), self.run_call(call, arm="on")
        for result in (off, on):
            result["scenario"] = None
        seen = []

        class Upstream(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                body = json.loads(request.content)
                purpose = request.headers.get("x-m036-purpose")
                seen.append(purpose)
                if purpose == "teacher_forced":
                    content = "Thanks! What is your notice period?"
                else:
                    payload = json.loads(body["messages"][1]["content"])
                    self.assert_blind(payload)
                    scores = {d: 4 for d in evidence.DIMENSIONS}
                    content = json.dumps({"scores": {"A": scores, "B": dict(scores, warmth_naturalness=5)},
                                          "errors": [{"arm": "A", "turn": 0, "dimension": "factual_claims",
                                                      "reason": "x", "critical": False,
                                                      "reference_ids": [payload["reference_evidence"][0]["id"]]}]})
                return httpx.Response(200, json={"choices": [{"message": {"content": content}}],
                                                 "usage": {"prompt_tokens": 10, "completion_tokens": 3}})

            @staticmethod
            def assert_blind(payload):
                text = json.dumps(payload)
                for leak in ('"off"', '"on"', "variant", "PHONE_M036", "deepseek"):
                    assert leak not in text, leak

        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, _env("off"), clear=True):
            out = Path(temp)
            (out / "evaluation").mkdir()
            journal = Journal(out / "j.sqlite", run_cap=200, call_cap=5)
            summary = asyncio.run(ev.evaluate([off, on], {call.source_id: call}, out, journal=journal, seed=17,
                                              teacher_turns=2, judges=True, scorer_command=None,
                                              upstream=Upstream()))
            cases = sorted(p.name for p in (out / "evaluation" / "scoring-cases").iterdir())
            exported_on = json.loads(next((out / "evaluation" / "scoring-cases").glob("*-on-*.json"))
                                     .read_text(encoding="utf-8"))
            usage = journal.summary()
        # M036 lane E: the real ledger's gate rows stay gate (production scores
        # is_gate = false only) and the boundary ledger rides as progress.
        items = [i for i in on["api"]["items"] if (i.get("text") or "").strip()]
        self.assertEqual([t["gate"] for t in exported_on["turns"]], [i.get("is_gate") is True for i in items])
        self.assertTrue(any(t["gate"] for t in exported_on["turns"]))
        self.assertEqual([p["question_key"] for p in exported_on["progress"]],
                         [b["question_key"] for b in on["api"]["boundaries"]])
        self.assertEqual(summary["failures"], [])
        self.assertEqual(summary["teacher_forced"]["by_arm"], {"off": 4, "on": 4})  # 2 turns x 2 draws per arm
        self.assertEqual(seen.count("blind_judge"), 2)
        warmth = summary["blind_judges"]["dimensions"]["warmth_naturalness"]
        # Only one paired call: a cluster interval needs >= 2 calls.
        self.assertEqual(warmth["status"], "INSUFFICIENT")
        self.assertEqual(summary["scoring"]["status"], "INSUFFICIENT")
        self.assertEqual(len(cases), 2)
        self.assertEqual(usage["requests"], len(seen))  # every request journaled (eval ids bypass call cap)

    def test_judge_failure_is_recorded_not_hidden(self):
        import httpx
        import tempfile
        from pathlib import Path
        from tools import m036_simulator_eval as ev
        from tools.m036_simulator_provider import Journal
        call = _call()
        off = self.run_call(call, arm="off")
        on = json.loads(json.dumps(off))
        on["variant"] = "on"
        off["scenario"] = on["scenario"] = None

        class Broken(httpx.AsyncBaseTransport):
            async def handle_async_request(self, request):
                return httpx.Response(200, json={"choices": [{"message": {"content": "{\"scores\": {}}"}}]})

        with tempfile.TemporaryDirectory() as temp, patch.dict(os.environ, _env("off"), clear=True):
            out = Path(temp)
            (out / "evaluation").mkdir()
            summary = asyncio.run(ev.evaluate([off, on], {call.source_id: call}, out,
                                              journal=Journal(out / "j.sqlite", run_cap=50, call_cap=5), seed=1,
                                              teacher_turns=0, judges=True, scorer_command=None, upstream=Broken()))
        self.assertEqual([f["layer"] for f in summary["failures"]], ["blind_judge"])
        self.assertEqual(summary["blind_judges"]["pairs"], 0)


class TestScenarios(_Base):
    def test_opt_out_stops_screening_with_no_later_writes(self):
        result = self.run_scenario("opt_out_withdrawal")
        self.assertEqual(result["failed_assertions"], [])
        self.assertIn("candidate.opt_out", [e["event"] for e in result["api"]["events"] if e.get("applied")])

    def test_callback_request_is_booked_in_memory_and_screening_stops(self):
        result = self.run_scenario("callback_q1")
        self.assertEqual(result["failed_assertions"], [])
        self.assertTrue(result["api"]["bookings"])

    def test_voicemail_never_reaches_consent_or_screening(self):
        result = self.run_scenario("voicemail_carrier")
        self.assertEqual(result["failed_assertions"], [])
        self.assertFalse(result["api"]["consented"])

    def test_late_old_leg_callbacks_really_land_after_the_new_leg_and_are_attributed(self):
        """Review finding: leg 2 only started after leg 1 had finished, so no
        old-leg event could ever arrive late. Now leg 2 is dispatched while leg
        1 tears down, and leg 1's held production callbacks land after it."""
        from tools import m036_simulator_scenarios as bank
        result = self.run_scenario("late_old_leg_events")
        self.assertEqual(result["api"]["legs"], 2)
        self.assertEqual(result["outcome"], "completed")
        self.assertEqual(bank.reconnect_continuity(result), [])
        self.assertEqual(bank.answers_owned(("q2", bank.A2))(result), [])
        late = result["api"]["old_leg_writes"]
        self.assertTrue(late, "the old session task issued no late call")
        self.assertTrue(all(w["writer_leg"] == 1 and w["current_leg"] == 2 for w in late))
        leg_start = next(r["at"] for r in result["trace"] if r["kind"] == "leg_start")
        self.assertTrue(all(w["at"] >= leg_start for w in late))
        self.assertNotIn("no_late_old_leg_write_observed", result["failed_assertions"])
        self.assertNotIn("old_leg_state_write_applied", result["failed_assertions"])
        # The hang-up reason belongs to its own leg (was sticky "reconnect_drop").
        hangups = [r for r in result["trace"] if r["kind"] == "candidate_hangup"]
        self.assertEqual(hangups[0]["reason"], "reconnect_drop")
        self.assertTrue(all(h["reason"] != "reconnect_drop" for h in hangups[1:]), hangups)
        # Known OFF-baseline finding the strict API exposes (owned by S16, not
        # S12): the second leg restarts per-item ids at phone-item-1, so its
        # transcript items collide with leg 1's ids.
        codes = {v["code"] for v in result["api"]["violations"] if not v.get("old_leg")}
        self.assertLessEqual(codes, {"conflicting_duplicate_item"})

    def test_empty_generation_and_slow_judges_are_recovered_and_bounded(self):
        for name in ("empty_generation", "slow_unavailable_judge"):
            with self.subTest(name=name):
                self.assertEqual(self.run_scenario(name)["failed_assertions"], [])


# M036 lane L final (review NICE 2 / design challenge SHOULD 6): the owed
# question re-said on a resumed leg is CUT by an unrelated reply. On the real
# SDK the resumed leg must do exactly what a never-dropped leg does with a cut
# notice question (one S07 hold), and nothing for the rejoin ack said over the
# continuity line; the rollback value keeps the earlier fail-closed refusal.
_LANE_L_UNRELATED = "I really enjoy cooking Italian food with my family on weekends."
_LANE_L_NEVER_DROPPED = (("q1", "I work in operations at a logistics company for five years.", False),
                         ("q2", _LANE_L_UNRELATED, True),
                         ("q2", "My notice period is thirty days.", False))
# Line 3 (said over Q2 on leg 1) is lost with the drop; leg 2 enters on q2.
_LANE_L_DROPPED = (("q1", "I work in operations at a logistics company for five years.", False),
                   ("q2", "Sorry, the line is breaking up.", True),
                   ("q2", "Yes, I can hear you.", True),
                   ("q2", _LANE_L_UNRELATED, True),
                   ("q2", "My notice period is thirty days.", False))


def _lane_l_run(answers, *, policy=None, drop=None):
    from tools import m036_simulator_scenarios as bank
    from tools import m036_simulator_session as session
    extra = {} if policy is None else {"PHONE_RECONNECT_PROBES": policy}
    with patch.dict(os.environ, _env("on", **extra), clear=True):
        return asyncio.run(session.run_call(bank.fixture(bank.Scenario("lane-l-cut-owed", answers)),
                                            variant="on", seed=17, speed=SCENARIO_SPEED, max_wall_sec=600.0,
                                            drop_after_lines=drop))


def _lane_l_s07(result):
    return {k.split(":", 1)[1]: v for k, v in result["production_log_counts"].items()
            if k.startswith("phone_essential_repair:")}


def _lane_l_diag(result) -> str:
    rows = [f'{r.get("at")} {r["kind"]} leg={r.get("leg", "")} {r.get("pace", "")} {str(r.get("text", ""))[:60]!r}'
            for r in result["trace"] if r.get("kind") in {"bot_line", "candidate", "leg_start", "candidate_hangup"}]
    return "\n".join(rows) + f"\n{_lane_l_s07(result)} {result.get('outcome')} {result.get('error')}"


class TestCutOwedQuestionOnAResumedLeg(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.never_dropped = _lane_l_run(_LANE_L_NEVER_DROPPED)
        cls.fresh = _lane_l_run(_LANE_L_DROPPED, drop=3)
        cls.none = _lane_l_run(_LANE_L_DROPPED, policy="none", drop=3)

    def _assert_cut_on_leg_two(self, result):
        """Precondition: leg 2 entered on q2, re-said it, and the unrelated
        reply was said over that re-said question (not the continuity line)."""
        from tools import m036_simulator_scenarios as bank
        diag = _lane_l_diag(result)
        self.assertEqual(bank.reconnect_continuity(result), [], diag)
        rows = [r for r in result["trace"] if r.get("kind") in {"bot_line", "candidate", "leg_start"}]
        start = next(i for i, r in enumerate(rows) if r["kind"] == "leg_start")
        leg2 = rows[start + 1:]
        bot2 = [r["text"] for r in leg2 if r["kind"] == "bot_line"]
        self.assertGreaterEqual(len(bot2), 2, diag)
        self.assertEqual(bot2[1], bank.Q2, "leg 2 must enter on the owed notice question\n" + diag)
        said = [r for r in leg2 if r["kind"] == "candidate"]
        self.assertEqual([r["text"] for r in said[:2]], ["Yes, I can hear you.", _LANE_L_UNRELATED], diag)
        self.assertEqual([r["pace"] for r in said[:2]], ["barge_in", "barge_in"], diag)
        q2_at = next(r["at"] for r in leg2 if r["kind"] == "bot_line" and r["text"] == bank.Q2)
        self.assertLess(said[0]["at"], q2_at, "the ack is said over the continuity line\n" + diag)
        self.assertGreater(said[1]["at"], q2_at, "the unrelated reply cuts the re-said question\n" + diag)

    def test_never_dropped_baseline_holds_one_repair_for_a_cut_notice_question(self):
        from tools import m036_simulator_scenarios as bank
        result = self.never_dropped
        self.assertEqual(bank.healthy_completion(result), [], _lane_l_diag(result))
        self.assertEqual(_lane_l_s07(result), {"essential_hold": 1}, _lane_l_diag(result))
        self.assertEqual(bank.answers_owned(("q2", "My notice period is thirty days."))(result), [])

    def test_resumed_leg_cut_owed_question_gets_exactly_the_never_dropped_repair(self):
        from tools import m036_simulator_scenarios as bank
        result = self.fresh
        self._assert_cut_on_leg_two(result)
        diag = _lane_l_diag(result)
        self.assertEqual(bank.healthy_completion(result), [], diag)
        decisions = _lane_l_s07(result)
        # Same S07 decision as the never-dropped leg; the entry-key count is
        # the only addition. The rejoin ack over the continuity line and the
        # line lost with the drop got no S07 decision at all.
        self.assertEqual(decisions.get("essential_hold"), _lane_l_s07(self.never_dropped).get("essential_hold"), diag)
        self.assertEqual(decisions, {"essential_hold": 1, "essential_reconnect_entry_key": 1}, diag)
        self.assertEqual(bank.answers_owned(("q2", "My notice period is thirty days."))(result), [], diag)
        self.assertNotIn("phone_reconnect_probes:reconnect_probes_unrecognized", result["production_log_counts"])

    def test_rollback_none_keeps_the_earlier_refusal_on_the_resumed_leg(self):
        from tools import m036_simulator_scenarios as bank
        result = self.none
        self._assert_cut_on_leg_two(result)
        diag = _lane_l_diag(result)
        self.assertEqual(bank.healthy_completion(result), [], diag)
        self.assertEqual(_lane_l_s07(result), {"essential_budget_unknown": 1}, diag)


if __name__ == "__main__":
    unittest.main()
