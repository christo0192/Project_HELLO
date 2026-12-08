"""M036 S27 code-first D3 (K4): the résumé-conflict hold through the REAL coordinator.

On a turn the résumé-conflict probe claims, a multi-part answer with a part
clearly missing is held (not committed); the probe is spoken exactly as
today; when the conflict loop lets go, the hand-off asks ONLY the missing
part (S26's one ask per key), and the next reply commits the question. The
loop dropping at its cap, or no budget, releases the hold: the held answer
commits and the plan moves on as today. ``PHONE_AUTO_PARTS_CONFLICT_HOLD=off``
and S27 off are identical to main for the same script.
"""

from __future__ import annotations

import asyncio
import unittest
from unittest.mock import AsyncMock, patch

import phone
import phone_auto_parts as ap
import phone_doubt_ask as d
from tests import test_m036_doubt_part_ask as s26
from tests.test_m036_auto_question_parts_call import AUTO_MARK, OFF, ON_CODE, _S27Call, plan_of

CONFLICT = {"resume_fact": "Sold MBA programs at an edtech company", "spoken_claim": "sold tech courses"}
PROBE_MARK = "does not line up with their resume"
Q10_1733 = ("um, yes, I have sold uh um edtech and technical tech background programs like full stack and uh um "
            "front end and back end engineering programs. Yeah.")
HOLD_OFF = {**ON_CODE, "PHONE_AUTO_PARTS_CONFLICT_HOLD": "off"}


class _ConflictCall(_S27Call):
    async def coordinator(self, **kwargs):
        # The résumé-conflict claims run only with the coverage judge on (its
        # production default); the judge itself is stubbed (no provider).
        return await super().coordinator(coverage_judge_enabled=True, **kwargs)

    async def conflict_call(self, clock, script, owe_before):
        agent, session, state, client, hooks = await self.coordinator()
        try:
            hooks["assistant_delivery_complete"].set()
            trace = []
            for index, (owed, text) in enumerate(script):
                if index in owe_before:
                    agent._owed_conflict_probe["value"] = True
                    agent._owed_conflict_probe["conflict"] = dict(CONFLICT)
                context = await self.turn(hooks, text)
                await asyncio.sleep(.05)
                snapshot = agent._endpointing_reply_snapshot
                instructions = "\n".join(str(i.get("content")) for i in context.items)
                trace.append({"owed": owed, "text": text, "instructions": instructions,
                              "keys": list(client.committed_keys)})
                line = snapshot.get("fallback") or ""
                if PROBE_MARK in instructions:
                    line = "Quick check: your resume mentions MBA programs, so which tech courses was that?"
                self.deliver(hooks, line)
                await agent._on_reply_delivered(False, hooks["speech_sequence"][0])
                await asyncio.sleep(.8)
            await asyncio.sleep(.8)
            before_close = list(client.committed_keys)
        finally:
            await self.close(hooks)
        await asyncio.sleep(.2)
        return {"trace": trace, "keys": before_close, "keys_after_close": list(client.committed_keys),
                "rows": {row["question_key"]: row for row in client.boundaries},
                "s26": s26.s26_categories(hooks),
                "log": [c.kwargs for c in hooks["log"].info.call_args_list
                        if c.kwargs.get("error_type") == ap.LOG_TYPE]}

    def run_conflict(self, profile, script, owe_before=(0,), plan=("q10", "q2", "q11")):
        self.PLAN27, self.WITH_PARTS = plan_of(plan), True
        verdicts = AsyncMock(side_effect=lambda *a, **k: d.VerdictResult(None, "timeout", 7))
        reading = AsyncMock(side_effect=AssertionError("no reading in code mode"))
        judge = AsyncMock(return_value=phone.PhoneCoverageVerdict(True, None, "model"))
        with patch.object(d, "request_verdict", verdicts), patch.object(ap, "request_reading", reading),                 patch.object(phone, "judge_phone_coverage", judge):
            return self.run_virtual(lambda clock: self.conflict_call(clock, script, set(owe_before)), profile)


def s27_events(out):
    return [l["error_category"] for l in out["log"] if l["error_category"].startswith(("conflict_hold", "code_"))]


class TestConflictHold(_ConflictCall):
    SCRIPT = (
        ("q10", Q10_1733),
        ("q10", "Yes, I moved from MBA programs to tech courses last year, full stack mostly."),
        ("q10", "Around one lakh each."),
        ("q2", "My target was ten enrolments a month and I usually hit twelve."),
        ("q11", "Top seller twice."),
    )

    def test_the_1733_q10_sequence(self):
        out = self.run_conflict(ON_CODE, self.SCRIPT)
        t = out["trace"]
        self.assertIn(PROBE_MARK, t[0]["instructions"], "the probe is spoken unchanged")
        self.assertNotIn(AUTO_MARK, t[0]["instructions"])
        self.assertNotIn("q10", t[1]["keys"], "held: nothing committed on the probe turn")
        self.assertIn(AUTO_MARK, t[1]["instructions"], "the hand-off asks only the missing part")
        ask = t[1]["instructions"].split(AUTO_MARK)[1].split(".")[0]
        self.assertIn("the average ticket size for each course", ask)
        self.assertNotIn("which courses they sold", ask)
        self.assertEqual(out["keys"], ["q10", "q2", "q11"])
        self.assertIn("q10", t[3]["keys"])
        self.assertEqual(s27_events(out)[:2], ["conflict_hold", "conflict_hold_part_ask"])
        self.assertEqual(out["s26"].count("doubt_ask_auto_parts"), 1, "one ask in the s26_doubt family")

    def test_hold_off_is_no_d3_and_s27_off_is_untouched(self):
        script = self.SCRIPT[:1] + self.SCRIPT[3:]
        off = self.run_conflict(HOLD_OFF, script)
        self.assertIn(PROBE_MARK, off["trace"][0]["instructions"])
        self.assertFalse([e for e in s27_events(off) if e.startswith("conflict_hold")])
        self.assertIn("q10", off["trace"][1]["keys"], "committed on the probe turn, as today")
        # The value off is byte-identical to the D3 code switched out entirely.
        with patch.object(ap, "conflict_hold_enabled", return_value=False):
            no_d3 = self.run_conflict(ON_CODE, script)
        self.assertEqual([t["instructions"] for t in off["trace"]], [t["instructions"] for t in no_d3["trace"]])
        self.assertEqual(off["keys"], no_d3["keys"])
        # S27 off: no S27 code runs at all, and the probe turn commits as today.
        readers = {name: AsyncMock(side_effect=AssertionError(name)) for name in ("code_reading", "auto_parts_for")}
        with patch.multiple(ap, **readers):
            s27_off = self.run_conflict(OFF, script)
        self.assertEqual(s27_events(s27_off), [])
        self.assertIn("q10", s27_off["trace"][1]["keys"])

    def test_a_complete_answer_is_never_held(self):
        script = (("q10", "Yes, I sold data science courses at around one lakh each."),
                  ("q2", "Ten enrolments, hit twelve."), ("q11", "Top."))
        out = self.run_conflict(ON_CODE, script)
        self.assertNotIn("conflict_hold", s27_events(out))
        self.assertIn("q10", out["trace"][1]["keys"])

    def test_no_fourth_ask_after_the_key_took_its_ask(self):
        # The part was already asked once on q10 (an ordinary S27 ask); a conflict on
        # the reply to it is never held: the key has no ask left.
        script = (("q10", "Yes."), ("q10", Q10_1733), ("q2", "Ten enrolments, hit twelve."), ("q11", "Top."))
        out = self.run_conflict(ON_CODE, script, owe_before=(1,))
        self.assertFalse([e for e in s27_events(out) if e.startswith("conflict_hold")])
        self.assertIn("q10", out["trace"][2]["keys"], "the conflict turn commits as today")


class TestConflictHoldEdges(_ConflictCall):
    def test_the_loop_dropping_at_its_cap_releases_the_hold(self):
        script = (("q10", Q10_1733), ("q10", "What do you mean?"),
                  ("q2", "Ten enrolments a month, hit twelve."), ("q11", "Top."))
        out = self.run_conflict({**ON_CODE, "PHONE_CONFLICT_MAX_REASKS": "0"}, script)
        events = s27_events(out)
        self.assertIn("conflict_hold", events)
        self.assertIn("conflict_hold_released", events)
        self.assertNotIn("conflict_hold_part_ask", events)
        t = out["trace"]
        self.assertNotIn(AUTO_MARK, t[1]["instructions"])
        self.assertIn("What sales targets were you given", t[1]["instructions"], "the hand-off asks the NEXT question")
        self.assertIn("q10", t[2]["keys"], "the held answer commits as it would have")
        self.assertEqual(out["keys"][:2], ["q10", "q2"])

    def test_a_second_conflict_on_the_same_key_is_not_held_again(self):
        script = (("q10", Q10_1733),
                  ("q10", "Yes, I moved from MBA programs to tech courses last year, full stack mostly."),
                  ("q10", "Around one lakh each."), ("q2", "Ten enrolments a month, hit twelve."), ("q11", "Top."))
        out = self.run_conflict(ON_CODE, script, owe_before=(0, 2))
        self.assertEqual(s27_events(out).count("conflict_hold"), 1)
        self.assertIn("q10", out["trace"][3]["keys"])

    def test_the_call_ending_while_held(self):
        # Review V3: the call ends on the probe: the held answer commits at the
        # end of the leg, exactly as it would have on the probe turn.
        out = self.run_conflict(ON_CODE, (("q10", Q10_1733),))
        self.assertEqual(out["keys"], [])
        self.assertEqual(out["keys_after_close"], ["q10"])
        released = [l for l in out["log"] if l["error_category"] == "conflict_hold_released"]
        self.assertEqual([l["rejection_reason"] for l in released], ["leg_end"])


class TestEveryHoldExitV3(_ConflictCall):
    """Review V3: a hold ends in the part ask or the commit of the held answer,
    on every exit, with today's disposition and no whole-question re-ask."""

    Q10_TEXT = ("Have you sold tech courses in your current or past roles, and if so, which courses did you sell "
                "and what was the average ticket size for each?")

    def exit_case(self, second):
        script = (("q10", Q10_1733), ("q10", second), ("q2", "Ten enrolments a month, hit twelve."), ("q11", "Top."))
        on = self.run_conflict(ON_CODE, script)
        today = self.run_conflict(HOLD_OFF, script)
        events = s27_events(on)
        self.assertIn("conflict_hold", events)
        self.assertIn("q10", on["keys_after_close"], "the held answer always gets its progress row")
        self.assertEqual(on["rows"]["q10"]["disposition"], today["rows"]["q10"]["disposition"])
        for step in on["trace"][1:]:
            self.assertNotIn(self.Q10_TEXT, step["instructions"], "the held question is never read again in full")
        return on

    def test_a_callback_request(self):
        out = self.exit_case("Can you call me back tomorrow evening?")
        self.assertTrue([l for l in out["log"] if l["error_category"] == "conflict_hold_released"])

    def test_a_hold_request(self):
        self.exit_case("Just give me a second.")

    def test_a_question_back(self):
        # The conflict loop takes the question back (it explains and asks
        # again), so the hold stays open; the next reply ends the loop and the
        # hand-off asks only the missing part, whose answer commits q10.
        script = (("q10", Q10_1733), ("q10", "Sorry, what exactly do you mean?"),
                  ("q10", "Yes, I moved from MBA programs to tech courses last year."),
                  ("q10", "Around one lakh each."), ("q2", "Ten enrolments a month, hit twelve."), ("q11", "Top."))
        out = self.run_conflict(ON_CODE, script)
        self.assertEqual(s27_events(out)[:2], ["conflict_hold", "conflict_hold_part_ask"])
        self.assertEqual(out["rows"]["q10"]["disposition"], "asked_answered")
        for step in out["trace"][1:]:
            self.assertNotIn(self.Q10_TEXT, step["instructions"])

    def test_a_reconciling_reply_asks_the_part(self):
        out = self.exit_case("Yes, I moved from MBA programs to tech courses last year, full stack mostly.")
        self.assertIn("conflict_hold_part_ask", s27_events(out))


if __name__ == "__main__":
    unittest.main()
