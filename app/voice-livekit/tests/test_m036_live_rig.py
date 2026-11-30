"""Small, deterministic, no-provider tests for the S17 audio rig."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from dataclasses import asdict
import io
import json
import logging
import math
from pathlib import Path
import tempfile
import shutil
import unittest
import wave

from tools import m036_live_audio as audio
from tools import m036_live_evidence as evidence
from tools import m036_live_scenarios as scenarios
from tools.m036_live_providers import configuration, read_environment, secrets_from
from tools.m036_live_rig import run_batch
from tools.m036_phone_simulator import network_forbidden


@contextmanager
def temporary_directory():
    # Outside the repository, removed even when a test fails.
    path = tempfile.mkdtemp(prefix="s17-unit-")
    try:
        yield path
    finally:
        shutil.rmtree(path, ignore_errors=True)


def checks():
    return {"lost_answers": 0, "wrong_question": 0, "repeated_questions": 0,
            "followups": 0, "unjustified_followups": 0, "unsupported_claims": 0,
            "legal_exact": True, "goodbye": True}


def clean_events():
    result = [{"kind": "audio_observation", "t": 0.}]
    for turn, base, latency in ((0, 0., 1.), (1, 10., 3.), (2, 20., 2.)):
        for kind, at in (("caller_end", 1.), ("stt_final", 1.3), ("llm_first_token", 1.5),
                         ("tts_first_frame", 1.8), ("bot_audio_start", 1. + latency),
                         ("bot_audio_end", 5.)):
            result.append({"kind": kind, "t": base + at, "turn": turn})
    return result


class EvidenceTests(unittest.TestCase):
    def test_latency_quantiles_from_common_timeline(self):
        metrics, turns = evidence.measure(clean_events(), ended_at=26, checks=checks())
        self.assertEqual(metrics["latency"]["samples"], [1., 3., 2.])
        self.assertEqual(metrics["latency"]["p50"], 2.)
        self.assertAlmostEqual(metrics["latency"]["p90"], 2.8)
        self.assertEqual(metrics["latency"]["max"], 3.)
        self.assertEqual(len(turns), 3)
        self.assertEqual(evidence.evaluate(metrics, scenarios.expectations())["status"], "PASS")

    def test_stage_stamps_never_borrow_the_next_reply(self):
        # Real 2026-11-28 smoke shape: the consent reply is fixed copy (no LLM),
        # so its turn must not report the NEXT turn's LLM token or TTS frame.
        events = [{"kind": "audio_observation", "t": 0.},
                  {"kind": "caller_start", "t": 10.8, "turn": "consent"},
                  {"kind": "caller_end", "t": 13.0, "turn": "consent"},
                  {"kind": "stt_final", "t": 13.9, "turn": "consent"},
                  {"kind": "tts_first_frame", "t": 14.65, "turn": "consent"},
                  {"kind": "bot_audio_start", "t": 14.65, "turn": "consent"},
                  {"kind": "bot_audio_end", "t": 18.5, "turn": "consent"},
                  {"kind": "caller_start", "t": 19.5, "turn": 0},
                  {"kind": "caller_end", "t": 20.3, "turn": 0},
                  {"kind": "stt_final", "t": 21.0, "turn": 0},
                  {"kind": "llm_first_token", "t": 22.0, "turn": 0},
                  {"kind": "tts_first_frame", "t": 22.4, "turn": 0},
                  {"kind": "bot_audio_start", "t": 22.4, "turn": 0},
                  {"kind": "bot_audio_end", "t": 31.8, "turn": 0}]
        _, turns = evidence.measure(events, ended_at=40., checks=checks())
        consent, first = turns
        self.assertIsNone(consent["llm_first_token"])
        self.assertEqual((consent["stt_final"], consent["tts_first_frame"]), (13.9, 14.65))
        self.assertEqual((first["stt_final"], first["llm_first_token"], first["tts_first_frame"]),
                         (21.0, 22.0, 22.4))
        # An unanswered turn takes no stamp from after the next caller turn.
        lone = [{"kind": "caller_start", "t": 1., "turn": 0}, {"kind": "caller_end", "t": 2., "turn": 0},
                {"kind": "caller_start", "t": 9., "turn": 1}, {"kind": "caller_end", "t": 10., "turn": 1},
                {"kind": "stt_final", "t": 10.5, "turn": 1}]
        _, turns = evidence.measure(lone, ended_at=20., checks=checks())
        self.assertIsNone(turns[0]["stt_final"])
        self.assertEqual(turns[1]["stt_final"], 10.5)

    def test_silent_bot_is_dead_air_failure(self):
        metrics, _ = evidence.measure([{"kind": "caller_end", "t": 2., "turn": 0}], ended_at=12., checks={})
        self.assertEqual(metrics["dead_air_4"], 1)
        self.assertEqual(metrics["dead_air_7"], 1)
        self.assertEqual(evidence.evaluate(metrics, scenarios.expectations())["status"], "FAIL")

    def test_repeated_question_fails(self):
        scenario = scenarios.invented()[-1]
        trace = [{"kind": "assistant_item", "phase": "screening", "question_key": "role",
                  "objective": "Describe your recent role."}] * 2
        planned = {"Describe your recent role.": "role"}
        results = evidence.semantic_checks(scenario, trace, [], [], [], planned)
        self.assertEqual(results["repeated_questions"], 1)
        # A re-ask after the first ask was CUT is not a repeat.
        cut = [dict(trace[0], interrupted=True), trace[1]]
        self.assertEqual(evidence.semantic_checks(scenario, cut, [], [], [], planned)["repeated_questions"], 0)
        metrics, _ = evidence.measure(clean_events(), ended_at=26., checks={**checks(), **results})
        self.assertEqual(evidence.evaluate(metrics, scenario.expected)["status"], "FAIL")

    def test_missing_measurement_never_passes(self):
        for missing in evidence.REQUIRED:
            metrics, _ = evidence.measure(clean_events(), ended_at=26., checks=checks())
            metrics[missing] = None
            with self.subTest(missing=missing):
                self.assertEqual(evidence.evaluate(metrics, scenarios.expectations())["status"], "INSUFFICIENT")

    def test_overlap_is_measured_in_voiced_bins(self):
        events = clean_events() + [{"kind": kind, "t": t} for kind, t in (
            ("caller_voiced", 5.), ("caller_voiced", 5.02), ("bot_voiced", 5.), ("bot_voiced", 5.02))]
        metrics, _ = evidence.measure(events, ended_at=26, checks=checks())
        self.assertAlmostEqual(metrics["talk_over_seconds"], .04)

    def test_stt_transcript_not_generated_text_pins_legal(self):
        scenario = scenarios.invented()[-1]
        bad = [{"fixed_text": "This call is recorded.", "text": "This call."}]
        result = evidence.semantic_checks(scenario, [], bad, [], [])
        self.assertIsNone(result["legal_exact"])
        good = [{"fixed_text": "This call is recorded.", "text": "this call is recorded"}]
        self.assertTrue(evidence.semantic_checks(scenario, [], good, [], [])["legal_exact"])

    def test_legal_readback_tolerates_only_the_bot_name_homophone(self):
        """Lane D: the checking STT hears "Christie" for the bot's name. That
        one token in that one place is tolerated; any other difference fails."""
        scenario = scenarios.invented()[-1]
        legal = ("Hi, this is Christy from Interview Kickstart, calling about your job application. "
                 "This call is recorded so the hiring team can review it. Is it okay to continue?")
        heard = legal.replace("Christy", "Christie").replace("Kickstart,", "Kickstart")
        result = evidence.semantic_checks(scenario, [], [{"fixed_text": legal, "text": heard}], [], [])
        self.assertTrue(result["legal_exact"])
        self.assertEqual(result["legal_mismatches"], [])
        self.assertEqual(result["legal_name_homophones"], 1)
        exact = evidence.semantic_checks(scenario, [], [{"fixed_text": legal, "text": legal}], [], [])
        self.assertEqual(exact["legal_name_homophones"], 0)
        still_wrong = {
            # Every difference the 2026-11-29 rig runs saw besides the name, and
            # the obvious neighbours of the allowance.
            "plural": heard.replace("Interview", "Interviews"),
            "replaced word": heard.replace("job", "java"),
            "inserted word": heard.replace("Hi, this", "Hi, Mrs. this"),
            "inserted title": heard.replace("is Christie", "is Mrs Christie"),
            "dropped word": heard.replace("so the hiring", "the hiring"),
            "other company": heard.replace("Kickstart", "Kickstack"),
            "contraction": heard.replace("it okay", "it ok"),
            "name elsewhere": heard.replace("hiring team", "hiring christie"),
            "other spelling": legal.replace("Christy", "Kristy"),
            "name dropped": legal.replace("Christy ", ""),
            "split name": legal.replace("Christy", "Chris tea"),
        }
        for label, text in still_wrong.items():
            with self.subTest(label=label):
                result = evidence.semantic_checks(scenario, [], [{"fixed_text": legal, "text": text}], [], [])
                self.assertIsNone(result["legal_exact"])
                self.assertEqual(len(result["legal_mismatches"]), 1)
                self.assertEqual(result["legal_name_homophones"], 0)
        # The allowance is about the bot's name only: "christie" expected and
        # "christy" heard is not the listed direction.
        self.assertFalse(evidence.legal_readback_matches("this is christie", "this is christy"))
        self.assertEqual(dict(evidence.LEGAL_NAME_HOMOPHONES), {"christy": frozenset({"christie"})})

    def test_wrong_question_and_lost_answers(self):
        scenario = scenarios.invented()[-1]
        trace = [{"kind": "caller_oracle", "question_key": "role", "turn": 1,
                  "text": "I managed operations.", "stt_text": "I managed operations."}]
        boundary = {"question_key": "notice", "turns": [{"speaker": "candidate", "text": "I managed operations."}]}
        result = evidence.semantic_checks(scenario, trace, [], [boundary], [])
        self.assertEqual(result["wrong_question"], 1)
        self.assertEqual(evidence.semantic_checks(scenario, trace, [], [], [])["lost_answers"], 1)

    def test_fragments_merged_into_one_stt_final_are_one_answer(self):
        # Real f0f90f23 shape: three back-to-back fragments, ONE Sarvam final
        # recorded on the last fragment; the boundary holds that final.
        scenario = scenarios.invented()[-1]
        merged = "Hi, I have two years in sales. I hold an MBA. I finished in October."
        trace = [{"kind": "caller_oracle", "question_key": "role", "turn": 0, "text": "Hi, I have two years in sales.",
                  "stt_text": ""},
                 {"kind": "caller_oracle", "question_key": "role", "turn": 0, "text": "I hold an MBA.", "stt_text": ""},
                 {"kind": "caller_oracle", "question_key": "role", "turn": 0, "text": "I finished in October.",
                  "stt_text": merged}]
        boundary = {"question_key": "role", "turns": [{"speaker": "candidate", "text": merged}]}
        result = evidence.semantic_checks(scenario, trace, [], [boundary], [])
        self.assertEqual((result["lost_answers"], result["wrong_question"]), (0, 0))
        # A group whose final never reached any boundary is still lost, once.
        self.assertEqual(evidence.semantic_checks(scenario, trace, [], [], [])["lost_answers"], 1)
        silent = [dict(row, stt_text="") for row in trace]
        self.assertEqual(evidence.semantic_checks(scenario, silent, [], [boundary], [])["lost_answers"], 1)

    def test_followups_are_justified_only_by_the_scenario(self):
        planned = {"Describe your recent role.": "role"}
        probe = [{"kind": "assistant_item", "phase": "screening", "question_key": "role",
                  "objective": "Which team did you manage?"},
                 {"kind": "assistant_item", "phase": "patience", "question_key": "role",
                  "objective": "Take your time."}]
        clean = scenarios.load("clean")[0]
        garbled = scenarios.load("garbled_numbers")[0]
        self.assertEqual(evidence.semantic_checks(clean, probe, [], [], [], planned)["unjustified_followups"], 1)
        result = evidence.semantic_checks(garbled, probe, [], [], [], planned)
        self.assertEqual((result["followups"], result["unjustified_followups"]), (1, 0))

    def test_latency_anchors_on_last_answer_speech_not_backchannel_or_noise(self):
        events = [{"kind": "audio_observation", "t": 0.},
                  {"kind": "caller_start", "t": 1., "turn": 0, "backchannel": True},
                  {"kind": "caller_end", "t": 1.5, "turn": 0, "backchannel": True},
                  {"kind": "caller_start", "t": 3., "turn": 0},
                  {"kind": "stt_final", "t": 4.4, "turn": 0},
                  {"kind": "caller_end", "t": 4., "turn": 0},
                  {"kind": "bot_audio_start", "t": 5.5, "turn": 0},
                  {"kind": "bot_audio_end", "t": 7., "turn": 0},
                  {"kind": "caller_start", "t": 8., "turn": 1, "speech": False},
                  {"kind": "caller_end", "t": 10., "turn": 1, "speech": False}]
        metrics, turns = evidence.measure(events, ended_at=30., checks=checks())
        self.assertEqual(metrics["latency"]["samples"], [1.5])
        self.assertEqual(metrics["dead_air_4"], 0)  # noise-only turn is not an unanswered answer
        self.assertEqual(turns[1]["kind"], "non_speech")

    def test_no_dead_air_after_bot_already_ended_the_call(self):
        events = [{"kind": "audio_observation", "t": 0.},
                  {"kind": "call_terminal", "t": 2.},
                  {"kind": "caller_start", "t": 3., "turn": 0}, {"kind": "caller_end", "t": 4., "turn": 0}]
        metrics, turns = evidence.measure(events, ended_at=20., checks=checks())
        self.assertEqual(metrics["dead_air_7"], 0)
        self.assertEqual(turns[0]["kind"], "after_terminal")

    def test_voicemail_and_wrong_person_must_end_at_the_gate(self):
        scenario = scenarios.load("voicemail")[0]
        self.assertNotEqual(scenario.consent_text, scenarios.CONSENT_TEXT)
        base = {"dead_air_7": 0, "talk_over_seconds": 0., "provider_errors": 0}
        self.assertEqual(evidence.evaluate({**base, "gate_allowed": True}, scenario.expected)["status"], "FAIL")
        self.assertEqual(evidence.evaluate({**base, "gate_allowed": False}, scenario.expected)["status"], "PASS")
        self.assertEqual(evidence.evaluate(base, scenario.expected)["status"], "INSUFFICIENT")

    def test_backchannel_must_not_cut_the_bot(self):
        scenario = scenarios.load("constant_backchannels")[0]
        metrics, _ = evidence.measure(clean_events() + [{"kind": "bot_cut", "t": 5.}], ended_at=26.,
                                      checks=checks())
        self.assertEqual(evidence.evaluate(metrics, scenario.expected)["status"], "FAIL")

    def test_budget_reserves_before_provider(self):
        estimate = evidence.estimate(scenarios.invented()[:10])
        self.assertGreater(estimate["reserved_wall_minutes"], 10)
        self.assertGreater(estimate["stt_minutes"], estimate["tts_minutes"])
        self.assertGreater(estimate["llm_calls"], 10)

    def test_aggregate_does_not_drop_missing_calls(self):
        rows = [{"verdict": {"status": "INSUFFICIENT"}, "metrics": {}},
                {"verdict": {"status": "FAIL"}, "metrics": {"lost_answers": 1}}]
        result = evidence.aggregate(rows)
        self.assertEqual(result["calls"], 2)
        self.assertEqual(result["lost_answers"]["measured_calls"], 1)
        self.assertIsNone(result["latency"]["p50"])

    def test_repo_output_rejected(self):
        with self.assertRaises(ValueError):
            evidence.safe_output(Path(__file__).resolve().parents[3] / "evidence")

    def test_configuration_fingerprints_different_profiles(self):
        first = configuration({"SARVAM_API_KEY": "alpha"}, "today")[1]
        self.assertNotEqual(first, configuration({"SARVAM_API_KEY": "beta"}, "today")[1])
        self.assertNotEqual(first, configuration({"SARVAM_API_KEY": "alpha"}, "new")[1])


class AudioTests(unittest.IsolatedAsyncioTestCase):
    async def test_barge_in_uses_actual_audio_start(self):
        class Clock:
            value = 0.

            def now(self):
                return self.value

            async def sleep(self, delay):
                self.value += delay
        clock = Clock()
        timeline = audio.Timeline(clock.now)
        clock.value = 2.
        caller = audio.Caller(None, timeline, audio.Recorder(), lambda frame: None, sleep=clock.sleep)
        await caller.play(b"\1\0" * 1600, audio.Behaviour(barge_offset=.8), turn=0, bot_start=2.)
        start = next(e for e in timeline.events if e["kind"] == "caller_start")
        self.assertAlmostEqual(start["t"], 2.8)
        self.assertAlmostEqual(start["t"] - 2., .8)

    async def test_caller_track_is_recorded_at_frame_slots_despite_timer_overshoot(self):
        class LateClock:
            value = 0.
            calls = 0

            def now(self):
                return self.value

            async def sleep(self, delay):
                # Windows-like timers: wake 0-15 ms late, irregularly.
                self.calls += 1
                self.value += delay + (.015 if self.calls % 3 else .004)
        clock = LateClock()
        timeline = audio.Timeline(clock.now)
        recorder = audio.Recorder()
        fed = []
        pcm = audio.pcm_bytes(3000 * math.sin(2 * math.pi * 440 * i / audio.RATE) for i in range(audio.RATE))
        caller = audio.Caller(None, timeline, recorder, fed.append, sleep=clock.sleep)
        await caller.play(pcm, audio.Behaviour(pause=0.), turn=0)
        start = next(e["t"] for e in timeline.events if e["kind"] == "caller_start")
        rendered = recorder.render("caller")
        offset = round(start * audio.RATE)
        # Contiguous, unsummed, ungapped: exactly the fed signal at its slot.
        self.assertEqual(rendered[offset:].tobytes(), pcm)
        self.assertEqual(b"".join(fed), pcm)
        voiced = [e["t"] for e in timeline.events if e["kind"] == "caller_voiced"]
        self.assertEqual(len(voiced), 50)
        self.assertEqual(len({round(t / .02) for t in voiced}), 50)  # one 20 ms bin each

    async def test_caller_dsp_runs_off_the_shared_event_loop(self):
        # Concurrent calls share one event loop for real-time audio; a 0.7 s
        # synchronous resample per clip stalled the OTHER call's playout.
        import threading
        from unittest.mock import patch
        loop_thread = threading.current_thread()
        seen = []

        def telephone(pcm, rate, **kwargs):
            seen.append(threading.current_thread() is not loop_thread)
            return pcm

        def silence_noise(seconds, noise):
            seen.append(threading.current_thread() is not loop_thread)
            return b"\0\0"

        async def synthesize(text, pace):
            return b"\1\0" * 160, 16000
        with temporary_directory() as directory, patch.object(audio, "telephone", telephone), \
                patch.object(audio, "silence_noise", silence_noise):
            caller = audio.Caller(audio.ClipCache(directory, synthesize), audio.Timeline(), audio.Recorder(),
                                  lambda pcm: None)
            await caller.prepare("Example.", audio.Behaviour())
            await caller.prepare("", audio.Behaviour(silence=.1))
        self.assertEqual(seen, [True, True])

    def test_render_matches_the_reference_mix(self):
        recorder = audio.Recorder()
        recorder.add("caller", 0., audio.pcm_bytes([1000, -2000, 30000]))
        recorder.add("caller", 2 / audio.RATE, audio.pcm_bytes([10000, 5, -32768]))
        recorder.add("caller", 10 / audio.RATE, audio.pcm_bytes([7]))
        expected = [1000, -2000, 32767, 5, -32768] + [0] * 5 + [7]
        self.assertEqual(list(recorder.render("caller")), expected)  # summed and clipped
        self.assertEqual(list(recorder.render("bot")), [])

    async def test_synthesis_cache_hashes_full_voice_profile(self):
        calls = []

        async def synthesize(text, pace):
            calls.append((text, pace))
            return b"\1\0" * 2205, 22050
        with temporary_directory() as directory:
            cache = audio.ClipCache(directory, synthesize)
            await cache.get("private synthetic text")
            await cache.get("private synthetic text")
            await cache.get("private synthetic text", rate=1.2)
            self.assertEqual(len(calls), 2)
            self.assertEqual(cache.hits, 1)
            self.assertTrue(all("private" not in path.name for path in Path(directory).iterdir()))

    async def test_mid_pause_noise_and_phone_band(self):
        async def synthesize(text, pace):
            return audio.pcm_bytes(5000 * math.sin(2 * math.pi * 1000 * i / 16000) for i in range(1600)), 16000
        with temporary_directory() as directory:
            caller = audio.Caller(audio.ClipCache(directory, synthesize), audio.Timeline(), audio.Recorder(), lambda pcm: None)
            pcm = await caller.prepare("Example.", audio.Behaviour(mid_pause=.2))
            self.assertEqual(len(pcm) // 2, 4800)
            self.assertEqual(pcm[1600:8000], b"\0" * 6400)
            noise = await caller.prepare("", audio.Behaviour(silence=.1, noise=.05))
            self.assertTrue(any(audio.samples(noise)))

    async def test_recording_has_shared_stereo_timeline(self):
        recorder = audio.Recorder()
        recorder.add("caller", 0., b"\1\0" * 160)
        recorder.add("bot", .01, b"\2\0" * 160)
        with temporary_directory() as directory:
            path = Path(directory) / "audio.wav"
            recorder.save(path)
            with wave.open(str(path), "rb") as handle:
                self.assertEqual(handle.getnchannels(), 2)
                self.assertEqual(handle.getframerate(), 16000)
                frames = audio.samples(handle.readframes(handle.getnframes()))
            self.assertEqual(list(frames[:4]), [1, 0, 1, 0])
            self.assertEqual(list(frames[320:324]), [0, 2, 0, 2])

    async def test_resample_rejects_out_of_band_frequency(self):
        high = audio.pcm_bytes(10000 * math.sin(2 * math.pi * 6500 * i / 16000) for i in range(1600))
        low = audio.pcm_bytes(10000 * math.sin(2 * math.pi * 1000 * i / 16000) for i in range(1600))
        high = audio.samples(audio.telephone(high, 16000))
        low = audio.samples(audio.telephone(low, 16000))
        rms = lambda data: math.sqrt(sum(x * x for x in data[100:-100]) / len(data[100:-100]))
        self.assertLess(rms(high), rms(low) * .1)


class ScenarioTests(unittest.TestCase):
    def test_thirty_plus_distinct_valid_controls_with_oracles(self):
        bank = scenarios.invented()
        self.assertGreaterEqual(len(bank), 30)
        self.assertEqual(len(bank), len({s.name for s in bank}))
        for scenario in bank:
            self.assertTrue(scenario.validate().expected)
        self.assertEqual(len({s.digest() for s in bank}), len(bank))

    def test_selection_balances_verdict_and_audio_categories(self):
        bank = []
        for verdict in ("Select", "Borderline", "Reject"):
            for category in ("clean", "garbled", "reconnect", "cut-heavy"):
                for number in range(2):
                    scenario = scenarios.invented()[-1]
                    scenario.name = f"{verdict}-{category}-{number}"
                    scenario.stratum = f"{verdict}/{category}"
                    bank.append(scenario)
        selected = scenarios.balanced_sample(bank, 12)
        self.assertEqual(len({s.stratum for s in selected}), 12)
        self.assertEqual([s.name for s in selected], [s.name for s in scenarios.balanced_sample(bank, 12)])

    def test_corpus_strata_come_from_verdict_and_audio_shape(self):
        bot = {"speaker": "bot", "text": "Question?"}
        def call(kind="initial", turns=()):
            return {"verdict": "Select", "attempt": {"kind": kind}, "turns": list(turns)}
        self.assertEqual(scenarios.audio_stratum(call("reconnect")), "Select/reconnect")
        fragmented = [bot] + [{"speaker": "candidate", "text": "part of an answer"}] * 4
        self.assertEqual(scenarios.audio_stratum(call(turns=fragmented)), "Select/cut-heavy")
        clipped = [bot, {"speaker": "candidate", "text": "yes"}, bot, {"speaker": "candidate", "text": "ok"},
                   bot, {"speaker": "candidate", "text": "I worked in sales for years"}]
        self.assertEqual(scenarios.audio_stratum(call(turns=clipped)), "Select/garbled")
        full = [bot, {"speaker": "candidate", "text": "I worked in sales for years"}]
        self.assertEqual(scenarios.audio_stratum(call(turns=full)), "Select/clean")

    def test_json_roundtrip_and_unknown_name_rejected(self):
        scenario = scenarios.invented()[0]
        with temporary_directory() as directory:
            path = Path(directory) / "fast.json"
            path.write_text(json.dumps(asdict(scenario)), encoding="utf-8")
            self.assertEqual(scenarios.load(str(path))[0].digest(), scenario.digest())
        with self.assertRaises(ValueError):
            scenarios.load("no-such-scenario")

    def test_corpus_ownership_follows_the_transcript_not_export_ranges(self):
        # Shape of real call f0f90f23: a skipped plan question, a two-fragment
        # answer, a follow-up, and Q&A after the invite.
        plan = [("q1", "Could you tell me about yourself and your most recent role?"),
                ("q2", "How did your actual results compare to your targets?"),
                ("q3", "How much talk time did you average and how many calls a day?"),
                ("q6", "What is your current yearly CTC, not including variable pay?"),
                ("q7", "What is your expected annual CTC for this role?")]
        bot = lambda i, text: {"i": i, "speaker": "bot", "gate": False, "text": text}
        cand = lambda i, text: {"i": i, "speaker": "candidate", "gate": False, "text": text}
        raw = {"turns": [
            {"i": 0, "speaker": "bot", "gate": True, "text": "This call is recorded. Is it okay to continue?"},
            {"i": 1, "speaker": "candidate", "gate": True, "text": "Yes."},
            bot(2, "Let's start: tell me about yourself and walk me through your most recent role."),
            cand(3, "I sold courses for two years."), cand(4, "Mostly tech courses."),
            bot(5, "On call volume, how much talk time and how many calls a day did you average?"),
            cand(6, "One and a half hours, a hundred dials."),
            bot(7, "That's solid. Just to check, was that inbound?"), cand(8, "Outbound."),
            bot(9, "What's your current yearly CTC, not counting variable pay?"), cand(10, "0.5"),
            bot(11, "And your expected annual CTC for this role?"), cand(12, "around seven"),
            bot(13, "Thanks. Do you have any questions for me?"),
            cand(14, "Can you tell me about the job?"), bot(15, "Sure."), cand(16, "Good")]}
        owners = scenarios.transcript_owners(raw, plan)
        self.assertEqual(owners, {3: "q1", 4: "q1", 6: "q3", 8: "q3", 10: "q6", 12: "q7",
                                  14: None, 16: None})
        self.assertEqual(scenarios.corpus_role("Can you tell me about the job?", None), "request")
        self.assertEqual(scenarios.corpus_role("Good", None), "non_answer")
        self.assertEqual(scenarios.corpus_role("0.5", "q6"), "answer")

    def test_scenario_set_file_keeps_identity_and_order(self):
        bank = scenarios.load("slow_long_pauses,clean,interrupt_every_line")
        with temporary_directory() as directory:
            path = Path(directory) / "scenario-set.json"
            path.write_text(json.dumps([asdict(s) for s in bank]), encoding="utf-8")
            loaded = scenarios.load(str(path))
        self.assertEqual([s.name for s in loaded], [s.name for s in bank])
        self.assertEqual([s.digest() for s in loaded], [s.digest() for s in bank])
        with temporary_directory() as directory:
            path = Path(directory) / "dup.json"
            path.write_text(json.dumps([asdict(bank[0])] * 2), encoding="utf-8")
            with self.assertRaises(ValueError):
                scenarios.load(str(path))


class EouBracketTests(unittest.IsolatedAsyncioTestCase):
    async def test_constant_detector_scores_below_the_unlikely_threshold(self):
        from tools.m036_live_providers import ConstantEOU, RealProviders
        detector = ConstantEOU(0.)
        self.assertTrue(await detector.supports_language("en"))
        self.assertLess(await detector.predict_end_of_turn(None), await detector.unlikely_threshold("en"))
        self.assertFalse(hasattr(detector, "stream"))  # non-streaming: the SDK's predict path
        with self.assertRaises(ValueError):
            RealProviders({}, "today", ".", eou_bound="median")

    def test_cli_default_is_the_min_bound(self):
        from tools.m036_live_rig import parser
        self.assertEqual(parser().parse_args(["--out", "x"]).eou_bound, "min")
        self.assertEqual(parser().parse_args(["--out", "x", "--eou-bound", "max"]).eou_bound, "max")


class SileroOnnxTests(unittest.TestCase):
    """The Windows-host VAD keeps production's model and thresholds."""

    def test_loads_bundled_model_on_onnxruntime_with_production_defaults(self):
        from unittest.mock import patch
        from tools import m036_live_providers as providers
        defaults = {"min_speech_duration": .05, "min_silence_duration": .25,
                    "prefix_padding_duration": .5, "max_buffered_speech": 60.,
                    "activation_threshold": .5}
        seen = {}

        def loader(**kwargs):
            seen.update(kwargs)
            return "vad"
        with patch.object(providers, "production_vad_defaults", lambda: dict(defaults)):
            try:
                from livekit.plugins import silero  # noqa: F401
                from pathlib import Path
                bundled = (Path(getattr(silero, "__file__", "") or "").parent
                           / "resources" / "silero_vad.onnx").is_file()
            except Exception:
                bundled = False
            if not bundled:
                # No real plugin with its bundled model here (bare CI, or a
                # sibling test's stub module installed first): None, no crash.
                self.assertIsNone(providers.silero_onnx_vad(loader))
                return
            self.assertEqual(providers.silero_onnx_vad(loader), "vad")
        # The bundled model path keeps load() off the (stubbed) native delegate.
        self.assertTrue(seen.pop("onnx_file_path").endswith("silero_vad.onnx"))
        self.assertEqual(seen, {**defaults, "sample_rate": 16000, "force_cpu": True})

    def test_absent_plugin_returns_none_not_a_crash(self):
        from tools import m036_live_providers as providers

        def broken(**kwargs):
            raise OSError("no onnxruntime")
        self.assertIsNone(providers.silero_onnx_vad(broken))


class SecurityTests(unittest.TestCase):
    def test_keys_are_redacted_from_artifacts_and_tracebacks(self):
        secret = "dummy-secret-for-test-only"
        with temporary_directory() as directory:
            path = Path(directory) / "result.json"
            evidence.save_json(path, {"error": secret, "trace": [secret]}, [secret])
            self.assertNotIn(secret, path.read_text())
        output = io.StringIO()
        handler = logging.StreamHandler(output)
        from tools.r1_stt_ab import _RedactingFilter
        handler.addFilter(_RedactingFilter([secret]))
        logger = logging.getLogger("s17-security-test")
        logger.addHandler(handler)
        logger.propagate = False
        try:
            try:
                raise ValueError(secret)
            except ValueError:
                logger.exception("provider failed: %s", secret)
            self.assertNotIn(secret, output.getvalue())
        finally:
            logger.removeHandler(handler)

    def test_env_validates_without_echoing_keys(self):
        env = "SARVAM_API_KEY=example-sarvam\nPHONE_LLM_API_KEY=example-llm\nPHONE_PRIMARY_MODEL=deepseek-v4-flash\nPHONE_LLM_SDK=openai\nPHONE_LLM_BASE_URL=https://api.deepseek.com/v1\nPHONE_LLM_REASONING_EFFORT=none\n"
        with temporary_directory() as directory:
            path = Path(directory) / "provider.env"
            path.write_text(env)
            values = read_environment(path)
            self.assertEqual(len(secrets_from(values)), 2)
            # Counters are not credentials: scrubbing "256" would corrupt numbers.
            self.assertEqual(secrets_from({"PHONE_JUDGE_MAX_TOKENS": "256", "PHONE_LLM_API_KEY": "example-llm"}),
                             ("example-llm",))
            path.write_text(env.replace("https://api.deepseek.com/v1", "https://worker.example/api/phone/dial"))
            with self.assertRaisesRegex(ValueError, "allowlisted") as error:
                read_environment(path)
            self.assertNotIn("example-llm", str(error.exception))

    def test_profile_is_the_deployed_phone_env_without_worker_or_database(self):
        from tools.m036_live_providers import production_profile
        profile = production_profile()
        self.assertEqual(profile["PHONE_SARVAM_NEGATIVE_SPEECH_THRESHOLD"], "0.55")
        self.assertEqual(profile["PHONE_TURN_MODE"], "toolless")
        for key in profile:
            self.assertFalse(key.startswith(("SUPABASE_", "LIVEKIT_", "WORKER_", "SCORING_")), key)
        self.assertNotIn("API_BASE", profile)
        self.assertNotIn("PHONE_AGENT_NAME", profile)

    def test_today_arm_forces_master_off_even_with_children_on(self):
        from tools.m036_live_providers import arm_environment, production_profile
        values = {"SARVAM_API_KEY": "k", "PHONE_LLM_API_KEY": "k", "SARVAM_TTS_VOICE": "anushka",
                  "PHONE_TURN_MODE": "toolfirst", "PHONE_PRIMARY_MODEL": "deepseek-v4-flash"}
        overrides = {"PHONE_M036_BUNDLE": "on", "PHONE_SAARAS_V4": "on", "PHONE_BULBUL_V4": "on",
                     "PHONE_OTHER_CHILD": "on"}
        env, ignored = arm_environment(values, "today", production_profile(), overrides)
        self.assertEqual(env["PHONE_M036_BUNDLE"], "off")
        self.assertEqual(env["PHONE_SAARAS_V4"], "on")  # child left ON: master OFF must neutralise it
        self.assertEqual((env["SARVAM_STT_MODEL"], env["SARVAM_TTS_MODEL"], env["SARVAM_TTS_VOICE"]),
                         ("saaras:v3", "bulbul:v3", "simran"))
        # The env file cannot move a key the deployed profile pins.
        self.assertEqual(env["PHONE_TURN_MODE"], "toolless")
        self.assertIn("PHONE_TURN_MODE", ignored)
        self.assertEqual(env["PHONE_PRIMARY_MODEL"], "deepseek-v4-flash")
        new, _ = arm_environment(values, "new", production_profile(), overrides)
        self.assertEqual((new["PHONE_M036_BUNDLE"], new["PHONE_SAARAS_V4"], new["PHONE_BULBUL_V4"],
                          new["PHONE_OTHER_CHILD"]), ("on", "on", "on", "on"))
        self.assertEqual(new["PHONE_BULBUL_V4_VOICE"], "simran_en_conversation")

    def test_profile_overrides_refuse_credentials_and_foreign_keys(self):
        from tools.m036_live_providers import read_profile_overrides
        with temporary_directory() as directory:
            path = Path(directory) / "profile.env"
            path.write_text("PHONE_X=on\n")
            self.assertEqual(read_profile_overrides(path), {"PHONE_X": "on"})
            for bad in ("PHONE_LLM_API_KEY=abc\n", "SUPABASE_URL=https://x\n", "API_BASE=https://w\n"):
                path.write_text(bad)
                with self.assertRaises(ValueError):
                    read_profile_overrides(path)

    def test_constructed_providers_must_match_the_arm(self):
        from tools.m036_live_providers import ProfileMismatch, check_effective
        today = {"stt": "saaras:v3", "tts": "bulbul:v3", "voice": "simran"}
        self.assertTrue(check_effective("today", today))
        with self.assertRaises(ProfileMismatch):
            check_effective("new", today)
        with self.assertRaises(ProfileMismatch):
            check_effective("new", {"stt": "saaras:v4", "tts": "bulbul:v4-flash", "voice": "simran"})

    def test_new_arm_must_run_at_the_configured_v4_pace(self):
        # Lane D final review finding 6: a rig run must prove the pace it ran at.
        from tools.m036_live_providers import ProfileMismatch, check_effective
        new = {"stt": "saaras:v4", "tts": "bulbul:v4-flash", "voice": "simran_en_conversation"}
        self.assertTrue(check_effective("new", {**new, "tts_pace": 1.2}, expected_tts_pace=1.2))
        for wrong in (1.0, None, "1.2"):
            with self.subTest(observed=wrong), self.assertRaises(ProfileMismatch) as caught:
                check_effective("new", {**new, "tts_pace": wrong}, expected_tts_pace=1.2)
            self.assertIn("tts_pace", str(caught.exception))
        # No expectation given (today arm, shim path): pace is recorded, not checked.
        self.assertTrue(check_effective("new", {**new, "tts_pace": 1.0}))

    def test_rig_ledger_accepts_only_production_worker_events(self):
        # Ported to the bundle's S12 ledger (tools.m036_simulator_api): the
        # allowlist IS production's PHONE_WORKER_EVENTS, so a live call's
        # truthful `assessment.aborted` applies and anything else is refused
        # and recorded (fail closed, never silently applied).
        import phone
        from tools.m036_live_providers import RIG_EPOCH, RIG_IDENTITY, rig_client_class
        client = rig_client_class(phone)(None, None)
        self.assertEqual(client.epoch, RIG_EPOCH)
        applied = asyncio.run(client.post_event(RIG_IDENTITY, "assessment.aborted", epoch=RIG_EPOCH))
        self.assertTrue(applied.ok)
        self.assertEqual(client.events[-1]["event"], "assessment.aborted")
        self.assertTrue(client.events[-1]["applied"])
        self.assertEqual(client.violations, [])
        refused = asyncio.run(client.post_event(RIG_IDENTITY, "dial.requested", epoch=RIG_EPOCH))
        self.assertFalse(refused.ok)
        self.assertEqual(client.violations[-1]["code"], "event_not_allowed")
        self.assertNotIn("applied", client.events[-1])
        # A stale epoch is fenced, never applied.
        stale = asyncio.run(client.post_event(RIG_IDENTITY, "call.answered", epoch=RIG_EPOCH + 1))
        self.assertEqual(stale.status, "ignored")
        self.assertEqual(client.violations[-1]["code"], "stale_epoch")
        with self.assertRaises(AttributeError):
            client.dial
        self.assertEqual(client.violations[-1], {"code": "unmodelled_endpoint", "name": "dial"})

    def test_strict_s12_ledger_has_no_dial_or_database(self):
        import phone
        from tools.m036_live_providers import rig_client_class
        client = rig_client_class(phone)(None, None)
        for method in ("dial", "request", "execute", "insert", "update_candidate", "create_candidate"):
            with self.subTest(method=method), self.assertRaises(AttributeError):
                getattr(client, method)
            self.assertEqual(client.violations[-1], {"code": "unmodelled_endpoint", "name": method})

    def test_a_ledger_violation_fails_the_verdict(self):
        metrics = {key: 0 for key in evidence.REQUIRED}
        metrics.update(latency={"max": 1.0}, legal_exact=True, goodbye=True, timing_complete=True)
        self.assertEqual(evidence.evaluate(metrics, {"max_lost_answers": 0})["status"], "PASS")
        failed = evidence.evaluate(dict(metrics, api_violations=1), {"max_lost_answers": 0})
        self.assertEqual(failed["status"], "FAIL")
        self.assertIn("api ledger violations: 1", failed["failures"])


class RunnerTests(unittest.IsolatedAsyncioTestCase):
    async def test_resume_skips_finished_exact_configuration_only(self):
        calls = []

        class Fake:
            async def run(self, scenario, folder, max_seconds):
                calls.append(scenario.name)
                return {"events": clean_events(), "ended_at": 26, "checks": checks(), "warnings": [], "limitations": []}

            async def aclose(self):
                pass
        with temporary_directory() as directory, network_forbidden():
            bank = scenarios.invented()[-1:]
            args = {"concurrency": 1, "max_minutes": 60, "factory": lambda scenario: Fake()}
            report = await run_batch(bank, "today", directory, "profile", **args)
            self.assertEqual(report["aggregate"]["PASS"], 1)
            await run_batch(bank, "today", directory, "profile", resume=True, **args)
            self.assertEqual(len(calls), 1)
            with self.assertRaises(ValueError):
                await run_batch(bank, "today", directory, "changed", resume=True, **args)

    async def test_provider_exception_text_never_reaches_artifacts(self):
        secret = "sk-test-only-" + "x" * 20

        class Leaky:
            async def run(self, scenario, folder, max_seconds):
                raise RuntimeError("upstream said " + secret)

            async def aclose(self):
                pass
        with temporary_directory() as directory, network_forbidden():
            report = await run_batch(scenarios.load("clean"), "today", directory, "p", concurrency=1,
                                     max_minutes=60, factory=lambda s: Leaky(), secrets=[secret])
            self.assertEqual(report["aggregate"]["PASS"], 0)
            for path in Path(directory).rglob("*.json"):
                self.assertNotIn(secret, path.read_text(encoding="utf-8"))
            row = json.loads((Path(directory) / "clean" / "result.json").read_text(encoding="utf-8"))
            self.assertEqual(row["verdict"]["status"], "FAIL")  # provider error is a failure, never a pass

    async def test_budget_rejection_makes_zero_provider_calls(self):
        with temporary_directory() as directory:
            with self.assertRaises(ValueError):
                await run_batch(scenarios.invented(), "new", directory, "profile", concurrency=2,
                                max_minutes=.01, factory=lambda scenario: self.fail("provider initialized before preflight"))

    async def test_compare_requires_matching_scenarios_and_retains_failures(self):
        with temporary_directory() as directory:
            root = Path(directory)
            for arm in ("today", "new"):
                folder = root / arm / "example"
                folder.mkdir(parents=True)
                metrics, _ = evidence.measure(clean_events(), ended_at=26., checks=checks())
                evidence.save_json(folder / "result.json", {"scenario": "example", "finished": True,
                    "scenario_sha256": "same", "verdict": {"status": "FAIL"}, "metrics": metrics})
            result = evidence.compare(root / "today", root / "new", root)
            # Failing in BOTH arms is not a regression, and never an improvement;
            # the still-failing call is reported with its audio link.
            self.assertEqual(result["status"], "MEASURED")
            self.assertFalse(result["improved"])
            self.assertFalse(result["new_arm_all_pass"])
            self.assertEqual(result["still_failing"], ["example"])
            self.assertIn("audio.wav", (root / "comparison.md").read_text(encoding="utf-8"))

    async def test_compare_never_measures_over_an_unreadable_result(self):
        with temporary_directory() as directory:
            root = Path(directory)
            metrics, _ = evidence.measure(clean_events(), ended_at=26., checks=checks())
            for arm in ("today", "new"):
                folder = root / arm / "example"
                folder.mkdir(parents=True)
                evidence.save_json(folder / "result.json", {"scenario": "example", "finished": True,
                    "scenario_sha256": "same", "verdict": {"status": "PASS"}, "metrics": metrics})
            broken = root / "new" / "broken"
            broken.mkdir()
            (broken / "result.json").write_text("{not json", encoding="utf-8")
            result = evidence.compare(root / "today", root / "new", root)
            self.assertEqual(result["status"], "INSUFFICIENT")
            self.assertEqual(len(result["unreadable"]), 1)



def write_arm(root, arm, statuses, failures=None, metrics_override=None):
    """One compare arm: {scenario: status} result.json rows on disk."""
    for name, status in statuses.items():
        folder = Path(root) / arm / name
        folder.mkdir(parents=True)
        metrics, _ = evidence.measure(clean_events(), ended_at=26., checks=checks())
        metrics.update((metrics_override or {}).get(name, {}))
        evidence.save_json(folder / "result.json", {
            "scenario": name, "finished": True, "scenario_sha256": name,
            "verdict": {"status": status, "failures": (failures or {}).get(name, [])},
            "metrics": metrics})


class ReviewFixTests(unittest.IsolatedAsyncioTestCase):
    """One test (or more) per S17 review finding; each fails on the unfixed code."""

    # F1: the static harness limitations must not make PASS unreachable.
    async def test_clean_measured_run_with_real_run_limitations_still_passes(self):
        from tools.m036_live_providers import RUN_LIMITATIONS

        class Fake:
            def __init__(self, warnings=()):
                self.warnings = list(warnings)

            async def run(self, scenario, folder, max_seconds):
                return {"events": clean_events(), "ended_at": 26, "checks": checks(),
                        "warnings": self.warnings, "limitations": list(RUN_LIMITATIONS)}

            async def aclose(self):
                pass
        self.assertTrue(RUN_LIMITATIONS)
        with temporary_directory() as directory, network_forbidden():
            report = await run_batch(scenarios.load("clean"), "today", directory, "p", concurrency=1,
                                     max_minutes=60, factory=lambda s: Fake())
            verdict = report["calls"][0]["verdict"]
            self.assertEqual(verdict["status"], "PASS")
            self.assertFalse(verdict["qualified"])  # limitations reported next to the verdict
            self.assertEqual(verdict["limitations"], RUN_LIMITATIONS)
        with temporary_directory() as directory, network_forbidden():
            report = await run_batch(scenarios.load("clean"), "today", directory, "p", concurrency=1,
                                     max_minutes=60, factory=lambda s: Fake(["ENERGY VAD FALLBACK"]))
            self.assertEqual(report["calls"][0]["verdict"]["status"], "INSUFFICIENT")

    # F2: requests / terminal lines / non-answers need no owning boundary.
    def test_non_answer_lines_are_not_scored_as_lost_answers(self):
        scenario = scenarios.load("opt_out")[0]
        for role in ("request", "terminal", "non_answer"):
            trace = [{"kind": "caller_oracle", "question_key": "role", "turn": 1, "role": role,
                      "text": "Please stop calling me.", "stt_text": "Please stop calling me."}]
            with self.subTest(role=role):
                self.assertEqual(evidence.semantic_checks(scenario, trace, [], [], [])["lost_answers"], 0)
        answer = [{"kind": "caller_oracle", "question_key": "role", "turn": 1, "role": "answer",
                   "text": "I managed operations.", "stt_text": "I managed operations."}]
        self.assertEqual(evidence.semantic_checks(scenario, answer, [], [], [])["lost_answers"], 1)

    def test_request_scenarios_give_the_real_answer_after_the_bot_reacts(self):
        for name in ("asks_repeat", "confused", "repeats_question_back", "many_questions", "hostile"):
            scenario = scenarios.load(name)[0]
            with self.subTest(name=name):
                first, second = scenario.lines[0], scenario.lines[1]
                self.assertNotEqual(first.role, "answer")
                self.assertTrue(first.awaits_reply())
                self.assertEqual((second.question_key, second.role), ("role", "answer"))
                self.assertEqual(scenario.expected["max_repeated_questions"], 1)
        for name, role in (("opt_out", "terminal"), ("callback_early", "terminal")):
            self.assertEqual(scenarios.load(name)[0].lines[0].role, role)
        midcall = scenarios.load("callback_midcall")[0]
        self.assertEqual(midcall.lines[-1].role, "terminal")
        with self.assertRaises(ValueError):
            scenarios.Scenario("x", [dict(scenarios.QUESTIONS[0])],
                               [scenarios.Line("a", "role", role="bogus")], scenarios.expectations()).validate()

    # F3: the rig's session handlers mirror production's state transitions.
    def test_rig_handlers_mirror_production_session_handlers(self):
        import phone
        from tools import m036_live_providers as providers
        cut = providers.stored_assistant_line(phone, "Could you tell me", True)
        self.assertTrue(cut.startswith(phone.INTERRUPTED_QUESTION_PREFIX.strip()))
        self.assertEqual(providers.stored_assistant_line(phone, "Thanks.", False), "Thanks.")

        class Bot:
            _screening_authorized, _turn_policy = True, "clarification"
        bot = Bot()
        providers.reset_turn_policy(bot)
        self.assertEqual(bot._turn_policy, "substantive")
        unauthorized = type("Gate", (), {"_turn_policy": "opening"})()
        providers.reset_turn_policy(unauthorized)
        self.assertEqual(unauthorized._turn_policy, "opening")
        emitted = []
        stamp = [12.5]
        module = type("Agent", (), {"_emit_phone_endpoint_delay": staticmethod(lambda a, b: emitted.append((a, b)))})
        providers.consume_endpoint_delay(module, stamp, 13.)
        providers.consume_endpoint_delay(module, stamp, 14.)
        self.assertEqual((emitted, stamp), ([(12.5, 13.)], [None]))
        fed = []
        window = type("W", (), {"on_final": lambda self, text: fed.append(text)})()
        broken = type("B", (), {"on_final": lambda self, text: 1 / 0})()
        providers.feed_windows(broken, window, "call me later")
        self.assertEqual(fed, ["call me later"])

    def test_production_handler_shapes_the_rig_mirrors_still_exist(self):
        # Drift guard: if production changes any of these, the rig must follow.
        source = (Path(__file__).resolve().parents[1] / "agent.py").read_text(encoding="utf-8")
        item = source[source.index("def _on_phone_item("):]
        item = item[:item.index("@session.on(", 1)]
        self.assertIn("text = (phone.INTERRUPTED_QUESTION_PREFIX + text).strip()", item)
        self.assertIn("latest_assistant[0] = text", item)
        self.assertLess(item.index("_maybe_arm_llm_authored_conflict"), item.index("_maybe_latch_goodbye"))
        created = source[source.index("def _on_phone_speech_created("):]
        created = created[:created.index("@session.on(", 1)]
        self.assertIn('setattr(agent, "_turn_policy", "substantive")', created)
        self.assertIn("endpoint_delay_eou[0] = None", created)
        self.assertIn("_emit_phone_endpoint_delay(t_eou, created_mono)", created)
        finals = source[source.index("def _on_phone_transcript_activity("):]
        finals = finals[:finals.index("@session.on(", 1)]
        self.assertIn("revocation_window.on_final(", finals)
        self.assertIn("qna_close_window.on_final(", finals)

    # F4: bot playout on an absolute schedule, no drift and no inserted gaps.
    async def test_pacer_absorbs_timer_overshoot_without_drift_or_gaps(self):
        class Clock:
            value = 0.

            def now(self):
                return self.value

            async def sleep(self, delay):
                # Every sleep overshoots by 60 % plus 2 ms, like the Windows timer.
                self.value += delay * 1.6 + .002 if delay > 0 else 0.
        clock = Clock()
        pacer = audio.Pacer(clock.now, clock.sleep)
        recorder = audio.Recorder()
        chunk = b"\x10\x27" * 320  # 20 ms of non-zero samples
        starts, gaps = [], []
        for _ in range(250):
            at, gap = pacer.place(.02)
            starts.append(at)
            gaps.append(gap)
            recorder.add("bot", at, chunk)
            await pacer.wait()
        self.assertEqual(max(gaps), 0.)
        for index, at in enumerate(starts):
            self.assertAlmostEqual(at, index * .02, places=9)
        self.assertLess(clock.value, 5. + .05)  # relative sleeps took 1.6x = 8 s
        track = recorder.render("bot")
        self.assertEqual(len(track), 250 * 320)
        self.assertNotIn(0, set(track))  # no inserted digital silence

    def test_pacer_reports_a_real_underrun_and_reanchors(self):
        now = [0.]
        pacer = audio.Pacer(lambda: now[0])
        self.assertEqual(pacer.place(.02), (0., 0.))
        now[0] = 1.  # the next chunk arrives ~1 s late: real silence
        at, gap = pacer.place(.02)
        self.assertEqual(at, 1.)
        self.assertAlmostEqual(gap, .98)
        pacer.reset()
        self.assertEqual(pacer.place(.02), (1., 0.))

    # F5: --verify fixed never reports goodbye / claims on unchecked lines.
    def test_verify_fixed_leaves_generated_line_checks_unmeasured(self):
        scenario = scenarios.load("clean")[0]
        legal = {"fixed_text": "This call is recorded.", "text": "this call is recorded"}
        fixed_only = evidence.semantic_checks(scenario, [], [legal], [], [], verify_mode="fixed")
        self.assertIsNone(fixed_only["goodbye"])
        self.assertIsNone(fixed_only["unsupported_claims"])
        self.assertTrue(fixed_only["legal_exact"])
        heard = [legal, {"text": "We will definitely hire you.", "fixed_text": None},
                 {"text": "Thank you, goodbye.", "fixed_text": None}]
        full = evidence.semantic_checks(scenario, [], heard, [], [], verify_mode="all")
        self.assertTrue(full["goodbye"])
        self.assertEqual(full["unsupported_claims"], 1)
        metrics, _ = evidence.measure(clean_events(), ended_at=26., checks={**checks(), **fixed_only})
        self.assertEqual(evidence.evaluate(metrics, scenario.expected)["status"], "INSUFFICIENT")

    # F6: a probe on the question answered by line 0 repeats that answer.
    def test_probe_on_first_question_repeats_the_known_answer(self):
        from tools.m036_live_providers import choose_reply
        scenario = scenarios.load("clean")[0]
        self.assertEqual(choose_reply(scenario, "role", set(), {}), (0, "line"))
        self.assertEqual(choose_reply(scenario, "role", {0}, {"role": 0}), (0, "repeat_known_fact"))
        self.assertEqual(choose_reply(scenario, "notice", {0, 1}, {"role": 0}), (None, "unknown"))
        self.assertEqual(choose_reply(scenario, None, {0, 1}, {"role": 0, "notice": 1}), (None, "unknown"))

    # F7: billed provider audio has its own cap, checked before and during a run.
    async def test_audio_budget_caps_billed_audio_before_and_during_the_run(self):
        calls = []

        class Fake:
            def __init__(self, usage):
                self.usage = usage

            async def run(self, scenario, folder, max_seconds):
                calls.append(scenario.name)
                return {"events": clean_events(), "ended_at": 26, "checks": checks(), "warnings": [],
                        "limitations": [], "usage": self.usage}

            async def aclose(self):
                pass
        bank = scenarios.load("clean,one_word")
        need = evidence.estimate(bank)["audio_minutes"]
        with temporary_directory() as directory:
            with self.assertRaises(ValueError):
                await run_batch(bank, "today", directory, "p", concurrency=1, max_minutes=600,
                                max_audio_minutes=need * .5,
                                factory=lambda s: self.fail("provider initialized before preflight"))
        with temporary_directory() as directory, network_forbidden():
            # The first call really used far more than reserved: the second never starts.
            heavy = {"stt_seconds": need * 120, "tts_seconds": 0., "verify_seconds": 0.}
            report = await run_batch(bank, "today", directory, "p", concurrency=1, max_minutes=600,
                                     max_audio_minutes=need * 1.01, factory=lambda s: Fake(heavy))
            self.assertEqual(len(calls), 1)
            self.assertEqual(len(report["not_run"]), 1)
            self.assertGreater(report["audio_minutes_used"], need)
            skipped = report["not_run"][0]
            # --resume later runs only the unstarted call, reserving only it.
            light = {"stt_seconds": 1., "billed": True}
            report = await run_batch(bank, "today", directory, "p", concurrency=1, max_minutes=600,
                                     resume=True, max_audio_minutes=evidence.estimate(
                                         scenarios.load(skipped))["audio_minutes"] * 1.01,
                                     factory=lambda s: Fake(light))
            self.assertEqual(calls[1:], [skipped])
            self.assertEqual(report["not_run"], [])
        # --partial-budget: a selection over the cap STARTS, runs in order while
        # each call fits, and leaves the rest NOT RUN; the cap is never relaxed.
        calls.clear()
        bank = scenarios.load("clean,one_word,short_no")
        first = evidence.estimate(bank[:1])["audio_minutes"]
        with temporary_directory() as directory, network_forbidden():
            # Each call bills exactly its reservation, so after the first nothing fits.
            spent = {"stt_seconds": first * 60, "billed": True}
            report = await run_batch(bank, "today", directory, "p", concurrency=1, max_minutes=600,
                                     max_audio_minutes=first * 1.01, partial_budget=True,
                                     factory=lambda s: Fake(spent))
            self.assertEqual(calls, [bank[0].name])
            self.assertEqual(report["not_run"], [s.name for s in bank[1:]])
            self.assertLessEqual(report["audio_minutes_used"], first * 1.01)
        from tools.m036_live_rig import parser
        args = parser().parse_args(["--out", "x", "--partial-budget"])
        self.assertTrue(args.partial_budget)
        self.assertFalse(parser().parse_args(["--out", "x"]).partial_budget)
        from tools.m036_live_rig import usage_minutes
        self.assertEqual(usage_minutes({"usage": {"billed": False, "stt_seconds": 600}}), 0.)
        self.assertEqual(usage_minutes({"usage": {"stt_seconds": 60, "tts_seconds": 30, "verify_seconds": 30}}), 2.)

    # F8: a silent gap INSIDE the bot's side of the call is dead air.
    def test_gap_between_bot_lines_without_caller_speech_is_dead_air(self):
        base = [{"kind": "audio_observation", "t": 0.},
                {"kind": "caller_start", "t": 0., "turn": 0}, {"kind": "caller_end", "t": 1., "turn": 0},
                {"kind": "stt_final", "t": 1.2, "turn": 0}, {"kind": "bot_audio_start", "t": 2.},
                {"kind": "bot_audio_end", "t": 3.}, {"kind": "bot_audio_start", "t": 11.},
                {"kind": "bot_audio_end", "t": 12.}]
        metrics, _ = evidence.measure(base, ended_at=13., checks=checks())
        self.assertEqual((metrics["dead_air_4"], metrics["dead_air_7"]), (1, 1))
        self.assertEqual(metrics["bot_internal_gaps"], [8.])
        answered = base + [{"kind": "caller_start", "t": 4., "turn": 1}, {"kind": "caller_end", "t": 8., "turn": 1}]
        metrics, _ = evidence.measure(answered, ended_at=13., checks=checks())
        self.assertEqual(metrics["dead_air_7"], 0)
        underrun = base[:6] + [{"kind": "bot_underrun", "t": 2.5, "gap": 5.}]
        metrics, _ = evidence.measure(underrun, ended_at=13., checks=checks())
        self.assertEqual((metrics["dead_air_4"], metrics["dead_air_7"]), (1, 0))

    # F9: follow-up caps per question / per call, and repeats heard in the audio.
    def test_followup_caps_and_spoken_repeats(self):
        planned = {"Describe your recent role.": "role"}
        probe = {"kind": "assistant_item", "phase": "screening", "question_key": "role"}
        trace = [dict(probe, objective=f"Clarify {n}?") for n in range(3)]
        garbled = scenarios.load("garbled_numbers")[0]
        result = evidence.semantic_checks(garbled, trace, [], [], [], planned)
        self.assertEqual((result["unjustified_followups"], result["followups_per_key"],
                          result["followups_per_call"]), (0, 3, 3))
        metrics, _ = evidence.measure(clean_events(), ended_at=26., checks={**checks(), **result})
        verdict = evidence.evaluate(metrics, garbled.expected)
        self.assertEqual(verdict["status"], "FAIL")
        self.assertTrue(any(f.startswith("followups_per_key") for f in verdict["failures"]))
        self.assertTrue(any(f.startswith("followups_per_call") for f in verdict["failures"]))
        # The coordinator labels a NEW question, but the audio re-asks the old one.
        clean = scenarios.load("clean")[0]
        labelled = [{"kind": "assistant_item", "phase": "screening", "question_key": "role",
                     "objective": "Describe your recent role."},
                    {"kind": "assistant_item", "phase": "screening", "question_key": "notice",
                     "objective": "What is your notice period?"}]
        heard = [{"text": "Could you describe your most recent role for me?"},
                 {"text": "Could you describe your most recent role for me please?"}]
        result = evidence.semantic_checks(clean, labelled, heard, [], [],
                                          {**planned, "What is your notice period?": "notice"})
        self.assertEqual(result["repeated_questions"], 1)
        cut = [heard[0] | {"interrupted": True}, heard[1]]
        self.assertEqual(evidence.semantic_checks(clean, labelled, cut, [], [], planned)["repeated_questions"], 0)
        # A closing line said twice is not a repeated QUESTION.
        closing = [{"kind": "assistant_item", "phase": "closing", "t": t, "objective": None} for t in (5., 9.)]
        goodbyes = [{"start": 3., "text": "That is everything I needed, thank you, goodbye."},
                    {"start": 7., "text": "That is everything I needed, thank you, goodbye."}]
        self.assertEqual(evidence.semantic_checks(clean, labelled + closing, goodbyes, [], [], planned)
                         ["repeated_questions"], 0)

    # F10: compare is a paired per-call transition table.
    async def test_compare_reports_paired_transitions_and_regressions(self):
        with temporary_directory() as directory:
            root = Path(directory)
            write_arm(root, "today", {"a": "FAIL", "b": "PASS", "c": "FAIL"},
                      {"a": ["lost_answers: 1 > 0"], "c": ["dead_air_7: 1 > 0"]})
            write_arm(root, "new", {"a": "PASS", "b": "PASS", "c": "FAIL"},
                      {"c": ["dead_air_7: 1 > 0"]})
            result = evidence.compare(root / "today", root / "new", root / "out-1")
            self.assertEqual(result["status"], "MEASURED")
            self.assertTrue(result["improved"])
            self.assertEqual(result["fixes"], ["a"])
            self.assertEqual({r["scenario"]: r["change"] for r in result["transitions"]},
                             {"a": "fix", "b": "same", "c": "same"})
            self.assertEqual(result["still_failing"], ["c"])
            self.assertIn("| a | FAIL | PASS | fix |", (root / "out-1" / "comparison.md").read_text(encoding="utf-8"))
        with temporary_directory() as directory:
            root = Path(directory)
            write_arm(root, "today", {"a": "FAIL", "b": "PASS"}, {"a": ["lost_answers: 1 > 0"]})
            write_arm(root, "new", {"a": "PASS", "b": "FAIL"}, {"b": ["goodbye"]})
            result = evidence.compare(root / "today", root / "new", root / "out-2")
            self.assertEqual(result["status"], "FAIL")  # b passes today and not on new
            self.assertFalse(result["improved"])
            self.assertEqual(result["regressions"], ["b"])
        with temporary_directory() as directory:
            root = Path(directory)
            write_arm(root, "today", {"a": "FAIL"}, {"a": ["lost_answers: 1 > 0"]})
            write_arm(root, "new", {"a": "FAIL"}, {"a": ["lost_answers: 1 > 0", "goodbye"]})
            result = evidence.compare(root / "today", root / "new", root / "out-3")
            self.assertEqual(result["status"], "FAIL")  # a new failure kind on new
            self.assertEqual(result["transitions"][0]["new_failure_kinds"], ["goodbye"])

    # Found while verifying F12: a coarse clock tick re-selected the old bot line.
    def test_next_reply_is_strictly_after_the_answered_bot_line(self):
        import time
        from tools.m036_live_providers import reply_after
        self.assertEqual(reply_after(12.797, 12.797), 12.798)  # same tick: the old start is excluded
        self.assertEqual(reply_after(13.5, 12.797), 13.5)
        self.assertEqual(reply_after(4., None), 4.)
        self.assertIs(audio.Timeline().clock, time.perf_counter)

    # Nits: fallback barge carried, repeated backchannels, cut of queued audio.
    def test_scenario_nits(self):
        from tools.m036_live_providers import fallback_behaviour, pending_audio
        every = scenarios.load("interrupt_every_line")[0]
        self.assertEqual(fallback_behaviour(every).barge_offset, .9)
        self.assertIsNone(fallback_behaviour(scenarios.load("clean")[0]).barge_offset)
        backchannels = [l for l in scenarios.load("constant_backchannels")[0].lines if l.behaviour.backchannel]
        self.assertEqual({l.question_key for l in backchannels}, {"role", "notice"})
        drop = scenarios.load("drop_reconnect")[0]
        self.assertTrue(any("surrogate" in text for text in drop.limitations))
        self.assertTrue(pending_audio([(3, b"\1\0"), (3, None)], 3))
        self.assertFalse(pending_audio([(2, b"\1\0"), (3, None)], 3))


def _ask(t, key, objective, text, **extra):
    return {"kind": "assistant_item", "t": t, "phase": "screening", "question_key": key,
            "objective": objective, "text": text, "interrupted": False, "fixed_copy": False, **extra}


def _log_row(t, error_type, category):
    return {"kind": "coordinator_log", "t": t,
            "record": {"event": "unknown_event", "error_type": error_type, "error_category": category}}


NOTICE = "What is your notice period?"


class RepeatSplitTests(unittest.TestCase):
    """Lane F: the repeated-question total stays; each repeat gets a class and
    the trace event behind it. Shapes are the 2026-11-29 rig calls."""

    def split(self, trace, events, total):
        return evidence.repeat_breakdown(trace, events, [], {NOTICE: "notice"}, total)

    def test_reasks_after_the_answer_are_unjustified(self):
        # pause_then_resume (new arm): "30 days." restated every turn.
        trace, events = [], []
        for index, at in enumerate((10., 20., 30.)):
            trace.append(_ask(at, "notice", NOTICE, "So, what is your notice period?"))
            events.append({"kind": "bot_audio_start", "t": at - 4.})
            if index < 2:
                trace.append({"kind": "caller_oracle", "turn": index, "question_key": "notice",
                              "role": "answer", "control": "repeat_known_fact" if index else False,
                              "stt_text": "30 days."})
                events.append({"kind": "stt_final", "t": at + 2., "turn": index, "text": "30 days."})
                trace.append(_log_row(at + 2., "phone_turn_overlap", "overlap_ask_capped"))
        result = self.split(trace, events, 2)
        self.assertEqual((result["total"], result["justified"], result["unjustified"]), (2, 0, 2))
        self.assertEqual([i["class"] for i in result["items"]], ["e", "e"])
        self.assertIn("answered", result["items"][0]["evidence"])

    def test_justified_classes_name_their_event(self):
        cases = (
            # S06 repeat request (40d8b9e5).
            ("a", [_log_row(12., "phone_repeat_presence", "repeat_hold")],
             [{"kind": "stt_final", "t": 12., "turn": 0, "text": "Repeat the question again."}], {}),
            # S13 missing-slot follow-up after "Yeah." (c29c2351).
            ("c", [_log_row(12., "phone_general_followup", "general_hold"),
                   {"kind": "caller_oracle", "turn": 0, "question_key": "notice", "role": "answer",
                    "control": False, "stt_text": "Yeah."}],
             [{"kind": "stt_final", "t": 12., "turn": 0, "text": "Yeah."}], {}),
            # The fixed "Are you still there?" after real silence (over_talker).
            ("d", [_log_row(15., "phone_silence", "prompt_timeout")], [],
             {"fixed_copy": True, "text": "Are you still there? No worries if you need a moment."}),
            # The delivery gate re-asks a question the earlier line never asked (noisy_line).
            ("b", [_log_row(12., "phone_delivery_gate", "mandatory_ask_drift_reask")],
             [{"kind": "stt_final", "t": 12., "turn": 0, "text": "30 days."}], {}),
            # The candidate kept talking about the previous answer (ac3f0397).
            ("b", [_log_row(12., "phone_turn_overlap", "overlap_reask"),
                   {"kind": "caller_oracle", "turn": 0, "question_key": "role", "role": "answer",
                    "control": False, "stt_text": "and I built the roadmap."}],
             [{"kind": "stt_final", "t": 12., "turn": 0, "text": "and I built the roadmap."}], {}),
        )
        for expected, extra_trace, extra_events, line in cases:
            with self.subTest(expected=expected):
                second = {"text": "And your notice period?", **line}
                trace = [_ask(10., "notice", NOTICE, "What is your notice period?"), *extra_trace,
                         _ask(20., "notice", NOTICE, second.pop("text"), **second)]
                events = [{"kind": "bot_audio_start", "t": 6.}, {"kind": "bot_audio_start", "t": 16.},
                          *extra_events]
                result = self.split(trace, events, 1)
                self.assertEqual(result["items"][0]["class"], expected)
                self.assertTrue(result["items"][0]["justified"])
                self.assertTrue(result["items"][0]["evidence"])

    def test_asked_twice_with_nothing_in_between_is_unjustified(self):
        trace = [_ask(10., "notice", NOTICE, "What is your notice period?"),
                 _ask(20., "notice", NOTICE, "And your notice period?")]
        result = self.split(trace, [{"kind": "bot_audio_start", "t": 16.}], 1)
        self.assertEqual(result["items"][0]["class"], "e")

    def test_compare_keeps_the_total_and_adds_the_split(self):
        with temporary_directory() as directory:
            root = Path(directory)
            for arm, extra in (("today", []), ("new", [_log_row(12., "phone_general_followup", "general_hold")])):
                folder = root / arm / "a"
                folder.mkdir(parents=True)
                trace = [_ask(10., "notice", NOTICE, "What is your notice period?"), *extra,
                         _ask(20., "notice", NOTICE, "And your notice period?")]
                metrics, _ = evidence.measure(clean_events(), ended_at=26.,
                                              checks={**checks(), "repeated_questions": 1})
                evidence.save_json(folder / "result.json", {
                    "scenario": "a", "finished": True, "scenario_sha256": "a",
                    "verdict": {"status": "FAIL", "failures": ["repeated_questions: 1 > 0"]},
                    "metrics": metrics, "ownership_trace": trace,
                    "events": [{"kind": "bot_audio_start", "t": 6.}, {"kind": "bot_audio_start", "t": 16.}]})
            result = evidence.compare(root / "today", root / "new", root / "out")
            self.assertEqual(result["status"], "MEASURED")  # the verdict rule is unchanged
            self.assertEqual(result["metric_deltas"]["repeated_questions"], 0)
            split = result["repeat_split"]
            self.assertEqual((split["today"]["total"], split["today"]["unjustified"]), (1, 1))
            self.assertEqual((split["new"]["total"], split["new"]["justified"]), (1, 1))
            self.assertEqual(split["new"]["by_class"]["c"], 1)
            table = (root / "out" / "comparison.md").read_text(encoding="utf-8")
            self.assertIn("| today | 1 | 0 | 1 |", table)
            # Lane F review F5: the per-call cells also show re-asks after a
            # heard answer (none here).
            self.assertIn("| a | 1 / 0 / 1 / 0 | 1 / 1 / 0 / 0 |", table)
            self.assertIn("After a heard answer", table)

    def _answered_then_reasked(self, final_text, extra_trace=()):
        trace = [_ask(10., "notice", NOTICE, "What is your notice period?"),
                 {"kind": "caller_oracle", "turn": 0, "question_key": "notice", "role": "answer",
                  "control": False, "stt_text": final_text},
                 *extra_trace,
                 _ask(20., "notice", NOTICE, "And your notice period?")]
        events = [{"kind": "bot_audio_start", "t": 6.}, {"kind": "bot_audio_start", "t": 16.},
                  {"kind": "stt_final", "t": 12., "turn": 0, "text": final_text}]
        return self.split(trace, events, 1)

    def test_ordinary_answers_are_not_repeat_requests(self):
        # Lane F review F5: the request pattern needs request wording with
        # an object; these answers were filed as justified (a) before.
        for text in ("I don't get any variable, my fixed is 5 lakhs.",
                     "I didn't get a hike last year.",
                     "I could not get leave, notice is 60 days.",
                     "My manager didn't understand my work."):
            with self.subTest(text=text):
                item = self._answered_then_reasked(text)["items"][0]
                self.assertEqual(item["class"], "e")
                self.assertTrue(item["after_heard_answer"])
        for text in ("Sorry, I didn't get that.", "Can you repeat the question?", "Come again?",
                     "I couldn't hear you.", "Sorry, which period do you mean?"):
            with self.subTest(text=text):
                self.assertEqual(self._answered_then_reasked(text)["items"][0]["class"], "a")

    def test_a_reask_after_a_heard_answer_is_unjustified_even_with_a_drift_event(self):
        # Lane F review F4/F5 (pause_then_resume, lane F tree): "30 days." was
        # heard, the delivery gate's drift re-ask asked notice again.
        result = self._answered_then_reasked(
            "30 days.", [_log_row(12., "phone_delivery_gate", "mandatory_ask_drift_reask")])
        self.assertEqual(result["items"][0]["class"], "e")
        self.assertEqual((result["justified"], result["unjustified"], result["after_heard_answer"]), (0, 1, 1))
        # The same after a cut or a continuation event.
        for row in (_log_row(12., "phone_turn_overlap", "overlap_reask"),
                    _log_row(12., "phone_m036_tail", "tail_truncated_ask_owed")):
            with self.subTest(event=row["record"]["error_category"]):
                self.assertEqual(self._answered_then_reasked("30 days.", [row])["items"][0]["class"], "e")

    def test_an_s13_followup_after_an_answer_stays_justified_but_is_counted(self):
        result = self._answered_then_reasked(
            "Yeah.", [_log_row(12., "phone_general_followup", "general_hold")])
        self.assertEqual(result["items"][0]["class"], "c")
        self.assertEqual((result["justified"], result["after_heard_answer"]), (1, 1))

    def test_a_result_without_a_trace_counts_its_repeats_as_unexplained(self):
        row = {"scenario": "x", "metrics": {"repeated_questions": 2}}
        split = evidence.repeat_split([row])
        self.assertEqual((split["total"], split["justified"], split["unjustified"]), (2, 0, 2))
        self.assertEqual(split["unexplained_calls"], ["x"])


if __name__ == "__main__":
    unittest.main()
