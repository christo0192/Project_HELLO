"""S13 fixed-wording golden trace (rollback proof). Synthetic, no providers.

The fixture ``tests/fixtures/m036_s13_fixed_golden.json`` was produced from
the S13 ON scenario battery on the tree BEFORE model-worded follow-ups were
added (bundle head e0397946). Under ``PHONE_FOLLOWUP_WORDING=fixed`` the
coordinator must reproduce it byte for byte: per-turn instructions, every
reply-snapshot value, every ``authorize_generation`` argument, every log call
(method, arguments and fields), every spoken ``say`` line, generated-reply
instructions, commit payloads, counters and the shared ledger.

Regenerate ONLY on a tree whose fixed behaviour is meant to change (never to
make a failing comparison pass):
``M036_WRITE_S13_GOLDEN=1 python -m unittest tests.test_m036_s13_fixed_golden``.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import unittest

from tests import test_m036_general_followups as s13

FIXTURE = Path(__file__).resolve().parent / "fixtures" / "m036_s13_fixed_golden.json"
FIXED = {**s13.ON, "PHONE_FOLLOWUP_WORDING": "fixed"}
Q = s13.Q
NEXT_Q = s13.NEXT_Q
_PAIR = lambda key: (("k1", Q[key]), ("k2", NEXT_Q))  # noqa: E731

#: (name, questions, candidate turns, run_turns options). Every option names a
#: harness feature of the S13 suite: split finals, cut follow-ups, repeats,
#: protected flows, a call end and a recovery during the hold.
SCENARIOS: list[tuple[str, tuple, list, dict]] = [
    ("challenge_%02d_%s" % (index, slot), _PAIR(q), [first, rest], {})
    for index, (q, first, slot, rest) in enumerate(s13.CHALLENGE)
]
SCENARIOS += [
    ("declined", _PAIR("q3"), ["I used to handle around 120 calls daily.", "I'd rather not say that."], {}),
    ("still_missing", _PAIR("q3"), ["I used to handle around 120 calls daily.", "Mostly inbound ones."], {}),
    ("complete", _PAIR("q8"), ["Immediately."], {}),
    ("split_final_resolved", _PAIR("q3"), ["I used to handle around 120 calls daily."],
     {"fragment": (0, "and about three hours of talk time")}),
    ("split_final_kept", _PAIR("q3"), ["I used to handle around 120 calls daily.", "About three hours."],
     {"fragment": (0, "Most of them were inbound calls from parents.")}),
    ("short_fragment_reask", _PAIR("q3"), ["I used to handle around 120 calls daily.", "About three hours."],
     {"fragment": (0, "mostly inbound ones")}),
    ("repeat_request", _PAIR("q3"), ["Around 120 calls daily.", "Can you repeat that please", "Three hours."], {}),
    ("cut_barge_answer", _PAIR("q3"), ["Around 120 calls daily.", "About three hours."], {"interrupt_probe": True}),
    ("cut_barge_decline", _PAIR("q3"), ["Around 120 calls daily.", "I'd rather not say that."],
     {"interrupt_probe": True}),
    ("cut_barge_reask", _PAIR("q3"), ["Around 120 calls daily.", "Mostly inbound ones.", "About three hours."],
     {"interrupt_probe": True}),
    ("presence_checks", _PAIR("q3"),
     ["I used to handle around 120 calls daily.", "Hello?", "Hello", "Three hours."], {}),
    ("hesitation", _PAIR("q3"), ["Around 120 calls daily.", "Hmm okay."], {}),
    ("withdrawal", _PAIR("q3"),
     ["Around 120 calls daily.", "I am not interested anymore, please don't call me again."], {}),
    ("callback", _PAIR("q3"), ["Around 120 calls daily.", "Can you call me back later? I'm busy right now."], {}),
    ("hangup_held", _PAIR("q3"), ["I used to handle around 120 calls daily."], {"end": "hangup"}),
    ("budget_three_keys", (("k1", Q["q3"]), ("k2", Q["q7"]), ("k3", NEXT_Q)),
     ["Around 120 calls daily.", "Three hours.", "My expected CTC is 6 lakhs.", "Negotiable."], {}),
    ("q7_decline_stance", _PAIR("q7"), ["My expected CTC is 6 lakhs.", "I'd rather not say."], {}),
    ("q7_amount_decline", _PAIR("q7"), ["Negotiable.", "I'd rather not say."], {}),
    ("q8_notice_counter_question", _PAIR("q8"), ["Yes, I can start by then.", "Why do you need that?"], {}),
    ("recovery_during_hold", _PAIR("q3"),
     ["I used to handle around 120 calls daily.", "About three hours."], {"recover": True}),
]


def _plain(value):
    """JSON-safe, order-stable rendering (repr for anything exotic)."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, (list, tuple)):
        return [_plain(item) for item in value]
    if isinstance(value, dict):
        return {str(key): _plain(value[key]) for key in sorted(value, key=str)}
    return repr(value)


def _log_rows(hooks) -> list:
    rows = []
    for method in ("info", "warn", "error", "warning", "debug"):
        mock = getattr(hooks["log"], method, None)
        for call in getattr(mock, "call_args_list", []) or []:
            rows.append([method, _plain(list(call.args)), _plain(dict(call.kwargs))])
    return rows


class GoldenRun(s13._S13Coordinator):
    """The S13 harness plus recorders for every candidate-facing surface."""

    async def coordinator(self, **kwargs):
        result = await super().coordinator(**kwargs)
        self._session = result[1]
        return result

    async def close(self, hooks):
        self._logs = _log_rows(hooks)
        await super().close(hooks)

    async def run_turns(self, clock, turns, *, recover=False, **kwargs):
        authorized: list = []
        self._recover = recover

        def setup(agent, hooks):
            original = agent.authorize_generation

            def record(objective, **options):
                authorized.append([objective, _plain(options),
                                   _plain(dict(agent._endpointing_reply_snapshot))])
                return original(objective, **options)
            agent.authorize_generation = record
        result = await super().run_turns(clock, turns, setup=setup, **kwargs)
        session = self._session
        result.update(
            authorized=authorized,
            says=_plain(list(session.say_calls)),
            generate_reply=list(session.instructions),
            logs=self._logs,
        )
        return result

    async def turn(self, hooks, text):
        context = await super().turn(hooks, text)
        if getattr(self, "_recover", False):
            # The held follow-up's generation was rejected (zero question
            # acts): the watchdog owns the reply and speaks the snapshot.
            self._recover = False
            agent = hooks["agent"]
            await agent._on_reply_expected()
            value = agent._on_generation_empty("question_mark_count")
            if asyncio.iscoroutine(value):
                await value
            await asyncio.sleep(.5)
        return context


def capture(profile=None) -> dict:
    """Run every scenario (default: FIXED) and return the comparable trace."""
    runner = GoldenRun("run")
    out: dict = {}
    for name, questions, turns, options in SCENARIOS:
        runner.QUESTIONS = questions

        def scenario(clock, turns=turns, options=options):
            return runner.run_turns(clock, turns, **options)
        out[name] = json.loads(json.dumps(_plain(runner.run_virtual(scenario, profile or FIXED)),
                                          sort_keys=True))
    return out


class TestS13FixedGolden(unittest.TestCase):
    maxDiff = None

    def test_fixed_wording_reproduces_the_pre_change_trace(self):
        current = capture()
        if os.environ.get("M036_WRITE_S13_GOLDEN") == "1":
            FIXTURE.parent.mkdir(parents=True, exist_ok=True)
            FIXTURE.write_text(json.dumps(current, indent=1, sort_keys=True) + "\n",
                               encoding="utf-8", newline="\n")
        golden = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertEqual(sorted(current), sorted(golden))
        for name in golden:
            with self.subTest(scenario=name):
                self.assertEqual(current[name], golden[name])

    def test_every_scenario_reached_its_path(self):
        golden = json.loads(FIXTURE.read_text(encoding="utf-8"))
        s13_logs = {name: golden[name]["s13"] for name in golden}
        self.assertIn("general_hold", s13_logs["challenge_00_q3.talk_time"])
        self.assertIn("general_fragment_kept", s13_logs["split_final_kept"])
        self.assertIn("general_fragment_resolved", s13_logs["split_final_resolved"])
        self.assertIn("general_interrupted_reask", s13_logs["short_fragment_reask"])
        self.assertIn("general_terminal_flush", s13_logs["hangup_held"])
        self.assertIn("general_repeat_exhausted_kept", s13_logs["presence_checks"])
        self.assertEqual(len(golden["recovery_during_hold"]["says"]), 2,
                         "the opening question, then the watchdog's recovery line")


if __name__ == "__main__":
    unittest.main()
