"""S23 coordinator harness: the real native coordinator on the S12 virtual clock.

Synthetic, no providers, generic phrases only (no transcript text). A ten-key
plan built from the reviewed production template shapes (S13 signatures);
each scripted candidate line answers whatever the bot asked last, and the
bot's line is the reply snapshot's verbatim fallback (the deterministic
stand-in for the model's own words). ``record`` returns everything a flag-off
comparison needs: every log call, every turn instruction, every commit
payload and the repair counters.
"""
from __future__ import annotations

import asyncio
import functools
import json

from tests.test_m036_repeat_presence import _S06Coordinator
from tests.test_phone_gate import _FakeSpeech, _default_state, _make_native_coordinator
import agent as agent_mod
import phone_m036_bundle

Q1 = "To start, could you tell me a little about yourself and walk me through your most recent role?"
Q2 = ("In your previous roles, how did your actual results compare to the targets you were expected "
      "to reach?")
Q3 = ("In your most recent role, how much talk time did you average and how many calls did you handle "
      "per day?")
Q4 = ("Have you worked day shifts before, and would you be comfortable working them from the "
      "Bangalore office?")
Q5 = ("Looking back at your company history, how long did you stay in each, and what led you to move "
      "from one to the next?")
Q6 = "What is your current annual CTC, not including any variable pay?"
Q7 = ("What is your expected annual CTC for this role, and how open are you to negotiating that number "
      "if an offer comes through?")
Q8_OPEN = "What is your notice period, and how soon could you join if things move ahead?"
Q9 = ("Are you currently living in Bangalore, and if so, which part of the city, or if not, are you "
      "willing to relocate?")
Q10 = ("In your previous role, which courses or products did you handle, and do you have experience "
       "selling tech courses?")
PLAN = (Q1, Q2, Q3, Q4, Q5, Q6, Q7, Q8_OPEN, Q9, Q10)

#: Generic answers, one per plan question, when nothing is volunteered early.
PLAIN = {
    Q1: "I have worked in inside sales for three years at an education company.",
    Q2: "I usually reached around one hundred and ten percent of my monthly target.",
    Q3: "About three hours of talk time and roughly one hundred and twenty calls a day.",
    Q4: "Yes, I have worked day shifts and the office is fine for me.",
    Q5: "I stayed two years at the first company and one year at the second, I moved for growth.",
    Q6: "My current CTC is 4 LPA.",
    Q7: "I am expecting 6 LPA and I am open to negotiation.",
    Q8_OPEN: "My notice period is 30 days.",
    Q9: "I stay in Koramangala.",
    Q10: "I handled data science courses, and yes I have sold tech courses.",
}

_M036_BASE = {name: "off" for name in phone_m036_bundle.CHILD_NAMES}
FLAG = "PHONE_EARLY_ANSWER_MAPPING"
#: The arms. ON is the whole bundle plus S23 (the shipped profile's shape).
ALL_ON = {**{name: "on" for name in phone_m036_bundle.CHILD_NAMES},
          "PHONE_CANDIDATE_QNA_HOLD": "off"}  # M061 S28: the hold has its own tests; this suite pins today's behaviour
OFF = {**_M036_BASE, "PHONE_M036_BUNDLE": "off", FLAG: "off"}
MASTER_OFF = {**ALL_ON, "PHONE_M036_BUNDLE": "off", FLAG: "on"}
CHILD_OFF = {**ALL_ON, "PHONE_M036_BUNDLE": "on", FLAG: "off"}
ON = {**ALL_ON, "PHONE_M036_BUNDLE": "on", FLAG: "on"}
#: Bundle profile config the shipped profile sets (joining date unknown).
CONFIG = {"PHONE_ROLE_JOINING_DATE": "UNKNOWN", "PHONE_TURN_MODE": "toolless",
          "PHONE_OBJECTIVE_PREEMPTIVE": "off"}


def plan_state(questions=PLAN):
    return _default_state(questions=[
        {"key": f"q{index}", "text": text, "mandatory": True, "hint": None}
        for index, text in enumerate(questions, start=1)
    ])


def _jsonable(value):
    try:
        json.dumps(value)
        return value
    except TypeError:
        return repr(value)


class EarlyAnswerFlow(_S06Coordinator):
    """Drives a whole scripted call; the candidate answers what was asked."""

    questions = PLAN

    async def coordinator(self, **kwargs):
        state = plan_state(self.questions)
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={})
        from unittest.mock import patch
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(turn_mode="toolless", state=state, **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.questions[0].spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    async def call(self, clock, answer_for, *, max_turns=14, script=None, lines=None, fragment=None,
                   before=None):
        """``answer_for(asked_line, index)`` -> the candidate line, or None to stop.

        ``script`` fixes the candidate lines instead; ``lines`` maps a turn index
        to the bot line delivered after it (standing in for the model's own
        words); ``fragment`` = (index, text): a second final of that exchange
        while its reply is still pre-audio."""
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []
            asked = hooks["latest_assistant"][0]
            for index in range(max_turns):
                text = script[index] if script is not None and index < len(script) else (
                    answer_for(asked, index) if script is None else None)
                if text is None:
                    break
                if before is not None and index in before:
                    before[index](agent)
                context = await self.turn(hooks, text)
                if fragment is not None and index == fragment[0]:
                    hooks["reply_started"].set()
                    hooks["speech_first_audio"].clear()
                    hooks["assistant_delivery_complete"].clear()
                    hooks["reply_handle"][0] = _FakeSpeech()
                    first = context
                    context = await self.turn(hooks, fragment[1])
                    context.items[:0] = first.items
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                trace.append({
                    "candidate": text,
                    "instructions": [str(i.get("content")) for i in context.items],
                    "fallback": snapshot.get("fallback"),
                    "objective": agent._generation_objective,
                    "keys": list(client.committed_keys),
                })
                asked = (lines or {}).get(index) or snapshot.get("fallback") or ""
                trace[-1]["delivered"] = asked
                self.deliver(hooks, asked)
            await asyncio.sleep(.8)
            result = self.snapshot(agent, client, hooks)
            calls = hooks["log"].info.call_args_list + hooks["log"].warn.call_args_list
            result.update(
                trace=trace,
                commits=[
                    {"key": row["question_key"], "index": row["expected_index"],
                     "covered": row["covered_question_keys"], "disposition": row["disposition"],
                     "source": row["source_event_id"]}
                    for row in client.boundaries
                ],
                logs=[
                    [str(call.args[0]) if call.args else "",
                     sorted((k, _jsonable(v)) for k, v in call.kwargs.items())]
                    for call in calls
                ],
                questions=[q.spoken_text for q in state.questions],
                drift_reasks=dict(agent._ask_drift_reask_counts)
                if hasattr(agent, "_ask_drift_reask_counts") else None,
            )
            return result
        finally:
            await self.close(hooks)


def answer_from(mapping, overrides=None):
    """An ``answer_for`` that answers the question the last line asked."""
    overrides = dict(overrides or {})

    def _answer(asked, index):
        if index in overrides:
            return overrides[index]
        for question, answer in mapping.items():
            if question == asked or (asked and asked.endswith(question)):
                return answer
        return None
    return _answer
