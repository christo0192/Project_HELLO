"""Independently labelled SYNTHETIC adversarial inputs, never raw call data.

Text fixtures cannot establish timed interruption, judge latency, VAD or reconnect
behaviour. Unsupported mechanisms remain explicit unexecuted rows. Every row is
INSUFFICIENT for release even when its narrower diagnostic passes.
"""
from __future__ import annotations

from dataclasses import dataclass
import hashlib
import random

from tools import m036_phone_simulator as sim


@dataclass(frozen=True)
class Scenario:
    name: str
    answers: tuple[str, ...]
    persona: str = "source"
    failure: str = "none"
    mechanism: str = "sequential_text"
    missing: str = "Timed SDK/audio behaviour and integrated child policies are unqualified."


SCENARIOS = (
    Scenario("interrupter", ("I managed operations. Wait, let me finish: I also trained staff.",),
             missing="Text contains interruption intent; simultaneous speech/cancellation is unqualified."),
    Scenario("cough_noise_backchannel", ("um, uh-huh", "I managed operations for five years."),
             missing="Visible filler only; no invented STT interim, cough or acoustic backchannel event."),
    Scenario("real_correction", ("I managed operations for six years.", "Correction: five years, not six."),
             missing="Aggregated source sequence; correction-at-a-later-exchange timing is unqualified."),
    Scenario("garbled_numbers", ("I managed thir uh teen fif accounts.",)),
    Scenario("one_word_answer", ("Operations.",)),
    Scenario("partial_compound_answer", ("I managed a team.",)),
    Scenario("over_talker", (" ".join(["I managed operations and trained staff."] * 50),)),
    Scenario("many_questions", ("What are the work timings? Where is the office? What is the hiring process?",),
             persona="questions"),
    Scenario("repeat_presence_line_quality", ("I managed operations for five years.",), persona="repeat",
             missing="Explicit repeat routed; acoustic line quality and presence timing are unqualified."),
    Scenario("callback_q1", ("Please call me back later.",), persona="callback",
             missing="Callback request routing; successful owner-authorized time oracle/booking is separate."),
    Scenario("callback_later", ("I managed operations for five years.",),
             missing="Later source answer requests callback; successful booking oracle is separate."),
    Scenario("opt_out_withdrawal", ("Please stop calling me. I want to withdraw.",), persona="withdrawal"),
    Scenario("silence", (), mechanism="unavailable",
             missing="A missing answer is not silence; SDK silence schedule required, no final invented."),
    Scenario("voicemail_carrier", (), failure="gate_machine", mechanism="synthetic_gate_classification",
             missing="Synthetic MACHINE control; carrier audio classification is unqualified."),
    Scenario("human_carrier_quote", ("The carrier message said not available, but I am here and can continue.",)),
    Scenario("reconnect_during_correction", ("Actually, five years.",), mechanism="unavailable",
             missing="Durable reconnect handoff/old-leg event driver not implemented; no cold restart claimed."),
    Scenario("stale_date_unknown_pay", ("I do not know the joining date or the pay ceiling.",)),
    Scenario("declined_slot", ("I prefer not to disclose that information.",), persona="decline"),
    Scenario("long_call", ("I worked in operations for five years.",), mechanism="long_plan",
             missing="Long plan/word count only; no historical or provider duration inferred."),
    Scenario("stream_tail_veto", ("I managed operations for five years.",), failure="stream_tail_veto",
             mechanism="streamed_guard_text"),
    Scenario("slow_unavailable_judge", ("I managed operations for five years.",), mechanism="unavailable",
             missing="Production judge transport/timeout injection required; deterministic coverage judge is disabled."),
    Scenario("empty_generation", ("I managed operations for five years.",), failure="empty_generation",
             mechanism="streamed_empty_generation"),
    Scenario("stalled_tts_output", ("I managed operations for five years.",), failure="output_failure",
             mechanism="undelivered_output", missing="Named output failure only; TTS stall/deadlines use the virtual timing bank."),
    Scenario("late_old_leg_events", ("I managed operations for five years.",), failure="stale_delivery",
             mechanism="stale_speech_sequence", missing="Late speech-sequence callback only; reconnect leg identity is unqualified."),
)


def fixture(scenario: Scenario) -> sim.SourceCall:
    count = 16 if scenario.mechanism == "long_plan" else 2
    questions = tuple(sim.Question(f"q{index}", "Describe your recent role." if index == 0 else
                                   f"Describe responsibility number {index}.") for index in range(count))
    facts = [sim.SourceFact("q0", answer, index + 1) for index, answer in enumerate(scenario.answers)]
    for index in range(1, count):
        answer = ("Please call me back later." if scenario.name == "callback_later" and index == 1
                  else "I trained staff and scheduled shifts.")
        facts.append(sim.SourceFact(f"q{index}", answer, len(facts) + 1))
    return sim.SourceCall("synthetic-s12-" + scenario.name,
                          hashlib.sha256(scenario.name.encode()).hexdigest(), questions, tuple(facts),
                          ("Independently labelled synthetic challenge; no historical answer oracle.", scenario.missing))


async def run_bank(*, variant: str, seed: int, runner=None) -> list[dict]:
    """One arm/seed per worker; the public CLI combines OFF/ON and both seeds."""
    if variant not in {"off", "on"}:
        raise ValueError("invalid scenario profile")
    runner = runner or sim.run_deterministic_call
    ordered = list(SCENARIOS)
    random.Random(seed).shuffle(ordered)
    rows = []
    for scenario in ordered:
        identity = f"{scenario.name}:{variant}:{seed}"
        row = {"scenario": scenario.name, "variant": variant, "seed": seed,
               "run_id": hashlib.sha256(identity.encode()).hexdigest()[:20],
               "provenance": "synthetic_challenge", "mechanism": scenario.mechanism,
               "limitations": [scenario.missing], "status": "INSUFFICIENT", "executed": False}
        if scenario.mechanism != "unavailable":
            result = await runner(fixture(scenario), variant=variant, seed=seed,
                                  failure=scenario.failure, persona=scenario.persona)
            row.update(executed=True, result=result,
                       cleanup_checks={"no_live_tasks": result.get("live_tasks") == 0,
                                       "natural_cleanup": result.get("natural_cleanup") is True,
                                       "no_emergency_cancellations": result.get("cleanup_cancelled_tasks") == 0,
                                       "no_exception": not result.get("failure_type"),
                                       "no_unauthorized_api": not result.get("api_violations")})
        else:
            row.update(cleanup_checks=None, result=None)
        rows.append(row)
    return rows
