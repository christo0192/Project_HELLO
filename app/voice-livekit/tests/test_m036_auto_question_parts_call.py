"""M036 S27: auto question parts through the REAL coordinator (stubbed reading).

* C8: the owner's call of 2026-12-07 replayed (plan and the candidate's words
  from ``tests/fixtures/m036_call_1207_auto_parts.json``): q10 asks only which
  courses and the ticket size, q2 only what the reading marks missing, q3 only
  the calls per day, each once; complete answers get no ask.
* C1: the reading sees everything the bot holds as the question's answer (a
  part given in an earlier turn on the same key is not asked).
* C5: a pay question with two parts: a reply that asks the bot a real question
  keeps S26's essential path; otherwise the parts are read.
* Every reading failure advances; the switch off reads nothing and leaves
  every instruction exactly as a plan without parts.
No provider is called: ``phone_auto_parts.request_reading`` is stubbed.
"""

from __future__ import annotations

import json
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import functools

from tests import test_m036_doubt_part_ask as s26
from tests.test_phone_gate import _QnaEventClient, _default_state, _make_native_coordinator, _qna_window
import agent as agent_mod
import phone_auto_parts as ap
import phone_doubt_ask as d

FIXTURE = json.loads((Path(__file__).resolve().parent / "fixtures" / "m036_call_1207_auto_parts.json")
                     .read_text(encoding="utf-8"))
OWNER_PLAN = tuple(FIXTURE["plan"])
TURN = {row["turn"]: row["text"] for row in FIXTURE["candidate_turns"]}

S27 = ap.FLAG
#: The reading-path tests run with PHONE_AUTO_PARTS_READING=model: the code
#: reader still decides every turn it can (an M asks at once, all given
#: advances) and only a turn it cannot tell takes the stubbed reading. The
#: launch value ``code`` is tested in tests/test_m036_code_first_call.py.
ON = {**s26.ON, S27: "on", "PHONE_AUTO_PARTS_READING": "model"}
ON_CODE = {**s26.ON, S27: "on", "PHONE_AUTO_PARTS_READING": "code"}
OFF = {**s26.ON, S27: "off"}

Q = {row["key"]: row["text"] for row in OWNER_PLAN}
LABELS = {row["key"]: [p["label"] for p in row["parts"]["items"]] for row in OWNER_PLAN if "parts" in row}

PAY2 = "What is your current CTC and how much is your expected CTC?"
PAY2_PARTS = {"v": "qp3", "items": [
    {"label": "their current ctc", "kind": "figure", "hints": {"units": ["lakh", "lakhs", "ctc"], "cues": ["current"]}},
    {"label": "how much their expected ctc is", "kind": "figure",
     "hints": {"units": ["lakh", "lakhs", "ctc"], "cues": ["expected", "expect"]}}]}
AUTO_MARK = "did not settle this part of the question you just asked:"


def plan_of(keys):
    by_key = {row["key"]: row for row in OWNER_PLAN}
    return tuple(by_key[k] for k in keys)


class _S27Call(s26._S26Call):
    PLAN27 = OWNER_PLAN
    WITH_PARTS = True

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": row["key"], "text": row["text"], "mandatory": row["mandatory"], "hint": None,
             **({"parts": row["parts"]} if self.WITH_PARTS and "parts" in row else {})}
            for row in self.PLAN27
        ])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                  **self.COORDINATOR_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(
                turn_mode="toolless", state=state, qna_close_window=_qna_window({})[0],
                client=_QnaEventClient(), **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(state.cursor).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def run27(self, profile, script, letters=None, *, plan=None, with_parts=True, ask_line=None):
        """``letters``: (question, assembled reply) -> letters string or None."""
        self.PLAN27 = plan if plan is not None else OWNER_PLAN
        self.WITH_PARTS = with_parts
        seen: list[tuple[str, str]] = []

        async def fake(question, parts, reply, **_):
            seen.append((question, reply))
            got = letters(question, reply) if letters is not None else None
            if got is None:
                return ap.ReadingResult(None, "timeout", 1200)
            return ap.ReadingResult(tuple(got.split()), "reading", 9)

        verdicts = AsyncMock(side_effect=lambda *a, **k: d.VerdictResult(None, "timeout", 7))
        hooks_seen = []
        original = s26.s26_categories

        def spy(hooks):
            hooks_seen.append(hooks)
            return original(hooks)

        with patch.object(ap, "request_reading", AsyncMock(side_effect=fake)), \
                patch.object(d, "request_verdict", verdicts), patch.object(s26, "s26_categories", spy):
            out = self.run_virtual(
                lambda clock: self.s26_call(clock, script, verdicts, ask_line or s26._keyed_ask), profile)
        out["s27_log"] = [
            call.kwargs for hooks in hooks_seen for call in hooks["log"].info.call_args_list
            if call.kwargs.get("error_type") == ap.LOG_TYPE
        ]
        out["readings"] = seen
        out["auto"] = [c for c in out["s26"] if c == "doubt_ask_auto_parts"]
        return out


def asks(out):
    return {step["text"]: step["instructions"] for step in out["trace"] if AUTO_MARK in step["instructions"]}


class TestOwnerCallReplayed(_S27Call):
    """C8: the 2026-12-07 call through the real coordinator."""

    SCRIPT = (
        ("q1", TURN[5]),
        ("q10", TURN[9]),
        ("q10", "Mostly data science and full stack courses, around one lakh each."),
        ("q2", TURN[13]),
        ("q2", "My monthly target was ten enrolments."),
        ("q3", TURN[17]),
        ("q3", "Around eighty calls a day."),
        ("q11", "I was the top seller of my team two quarters in a row."),
    )

    @staticmethod
    def owner_letters(question, reply):
        if question == Q["q10"]:
            return "A A A" if "data science" in reply else "A M M"
        if question == Q["q2"]:
            return "A A" if "ten enrolments" in reply else "M A"
        if question == Q["q3"]:
            return "A A" if "eighty" in reply else "A M"
        return "A A"

    def test_each_owner_reply_gets_one_part_only_ask(self):
        out = self.run27(ON, self.SCRIPT, self.owner_letters)
        self.assertEqual(out["keys"], ["q1", "q10", "q2", "q3", "q11"], "each question committed once, in order")
        s26._held_and_committed(self, out, self.SCRIPT)
        self.assertEqual(len(out["auto"]), 3, out["s26"])
        got = asks(out)
        q10, q2, q3 = got[TURN[9]], got[TURN[13]], got[TURN[17]]
        self.assertIn("which courses they sold; and the average ticket size for each course", q10)
        self.assertNotIn(LABELS["q10"][0], q10)
        self.assertIn(LABELS["q2"][0], q2)
        self.assertNotIn(LABELS["q2"][1], q2)
        self.assertIn(LABELS["q3"][1], q3)
        self.assertNotIn(LABELS["q3"][0], q3)
        for text in (q10, q2, q3):
            for question in Q.values():
                self.assertNotIn(question, text, "the whole question is never read again")
            self.assertNotIn("The question, for your reference only", text)
        # Code-first: q10 and q3 are decided in code (a part clearly missing);
        # only q2 (a cue word with no number: the code cannot tell) is read.
        self.assertEqual([q for q, _ in out["readings"]], [Q["q2"]])
        decided = [l["error_category"] for l in out["s27_log"] if l["error_category"].startswith(("code_", "model_"))]
        self.assertEqual(decided, ["code_ask", "model_reading_ok", "code_ask"])
        self.assertNotIn(Q["q11"], [q for q, _ in out["readings"]], "a single-part question is never read")
        self.assertNotIn(Q["q1"], [q for q, _ in out["readings"]], "a reviewed question keeps today's path")

    def test_complete_answers_get_no_ask(self):
        script = (
            ("q1", TURN[5]),
            ("q10", "Yes, I sold data science courses at around one lakh each."),
            ("q2", "My monthly target was ten enrolments and I hit twelve."),
            ("q3", "My average talk time was three hours and I made around eighty calls a day."),
            ("q11", "I was the top seller of my team two quarters in a row."),
        )
        out = self.run27(ON, script, lambda q, r: "A A A" if q == Q["q10"] else "A A")
        self.assertEqual(out["keys"], ["q1", "q10", "q2", "q3", "q11"])
        self.assertEqual(out["auto"], [])
        self.assertEqual(asks(out), {})
        # q10 and q3 are all given in code; q2's open part takes the reading.
        self.assertEqual([q for q, _ in out["readings"]], [Q["q2"]])

    def test_child_off_reads_nothing_and_is_byte_identical_to_no_parts(self):
        readers = {name: MagicMock(side_effect=AssertionError(name))
                   for name in ("auto_parts_for", "request_reading", "shortcut_letters", "instruction_for")}
        with patch.multiple(ap, **readers):
            with_parts = self.run27(OFF, self.SCRIPT[:4], with_parts=True)
        without = self.run27(OFF, self.SCRIPT[:4], with_parts=False)
        for name, reader in readers.items():
            self.assertEqual(reader.call_count, 0, name)
        self.assertEqual([t["instructions"] for t in with_parts["trace"]],
                         [t["instructions"] for t in without["trace"]])
        self.assertEqual(with_parts["keys"], without["keys"])
        self.assertEqual(with_parts["auto"], [])


class TestFailOpen(_S27Call):
    def test_every_failure_advances(self):
        plan = plan_of(("q3", "q11"))
        # A reply the code cannot tell (cue words, no numbers) takes the reading.
        script = (("q3", "My talk time was good and the calls were fine."), ("q11", "Top seller twice."))
        for reason in ("timeout", "breaker_open", "disabled", "provider_error", "unparsable", "internal_error"):
            with self.subTest(reason=reason):
                async def failing(question, parts, reply, **_):
                    return ap.ReadingResult(None, reason, 5)
                verdicts = AsyncMock(side_effect=lambda *a, **k: d.VerdictResult(None, "timeout", 7))
                self.PLAN27, self.WITH_PARTS = plan, True
                with patch.object(ap, "request_reading", AsyncMock(side_effect=failing)), \
                        patch.object(d, "request_verdict", verdicts):
                    out = self.run_virtual(lambda clock: self.s26_call(clock, script, verdicts), ON)
                self.assertEqual(out["keys"], ["q3", "q11"])
                self.assertNotIn("doubt_ask_auto_parts", out["s26"])

    def test_a_bare_yes_is_read_in_code_with_no_request(self):
        plan = plan_of(("q10", "q11"))
        out = self.run27(ON, (("q10", "Yes."), ("q10", "Data science courses, one lakh each."),
                              ("q11", "Top seller twice.")), lambda q, r: "A A A", plan=plan)
        self.assertEqual(out["readings"], [])
        self.assertEqual(len(out["auto"]), 1)
        self.assertIn("which courses they sold; and the average ticket size for each course",
                      asks(out)["Yes."])
        self.assertEqual(out["keys"], ["q10", "q11"])


class TestReadingLogV5(_S27Call):
    """Review V5: one content-free line per reading names its outcome and duration."""

    def test_each_reading_logs_outcome_and_duration(self):
        plan = plan_of(("q3", "q11"))
        unsure = "My talk time was good and the calls were fine."
        ok = self.run27(ON, (("q3", unsure), ("q3", "Eighty calls."), ("q11", "Top.")),
                        lambda q, r: "A M", plan=plan)
        lines = [l for l in ok["s27_log"] if l["error_category"].startswith("model_reading_")]
        self.assertEqual([(l["error_category"], l["rejection_reason"], l["duration_ms"], l["schema"]) for l in lines],
                         [("model_reading_ok", "reading", 9, "g0.m0.u2.n0")])
        failed = self.run27(ON, (("q3", unsure), ("q11", "Top.")), lambda q, r: None, plan=plan)
        lines = [l for l in failed["s27_log"] if l["error_category"].startswith("model_reading_")]
        self.assertEqual([(l["error_category"], l["rejection_reason"]) for l in lines],
                         [("model_reading_unavailable", "timeout")])
        for line in ok["s27_log"] + failed["s27_log"]:
            self.assertNotIn("minutes", repr(line), "no candidate words")


class TestPlanLineG2(_S27Call):
    """Fix round 2, G2: one content-free plan line per call when S27 is on."""

    def plan_lines(self, out):
        return [l for l in out["s27_log"] if l["error_category"] in ("plan_parts", "plan_parts_none")]

    def test_the_line_names_what_the_plan_carried(self):
        plan = plan_of(("q1", "q10", "q3", "q11"))
        script = (("q1", TURN[5]),)
        on = self.run27(ON, script, plan=plan)
        self.assertEqual([(l["error_category"], l["schema"], l["option_count"]) for l in self.plan_lines(on)],
                         [("plan_parts", "p4.w2.e2.d0.h5.t5", 2)])
        none = self.run27(ON, script, plan=plan, with_parts=False)
        self.assertEqual([(l["error_category"], l["schema"]) for l in self.plan_lines(none)],
                         [("plan_parts_none", "p4.w0.e0.d0.h0.t0")])
        off = self.run27(OFF, script, plan=plan)
        self.assertEqual(self.plan_lines(off), [])


class TestHeldWordsC1(_S27Call):
    """C1: a part the candidate gave on an earlier turn of the same question
    (here before their question back) is read with the reply, and not asked."""

    def test_an_earlier_turn_on_the_key_counts(self):
        plan = plan_of(("q3", "q11"))
        # A question back (the inherited clarification route holds the key and
        # asks the question again), then the rest of the answer.
        first = "My talk time was forty minutes, but first, can you tell me the salary for this role?"
        second = "And around eighty calls a day."

        def letters(question, reply):
            return ("A" if "forty" in reply else "M") + " " + ("A" if "eighty" in reply else "M")

        out = self.run27(ON, (("q3", first), ("q3", second), ("q11", "Top seller twice.")), letters, plan=plan)
        self.assertEqual(out["keys"], ["q3", "q11"])
        self.assertEqual(out["auto"], [], "nothing is asked: both parts were given")
        # Both turns are decided in code: the first asks nothing (a question
        # back holds the key), the second reads the held words with it.
        self.assertEqual(out["readings"], [])
        decided = [(l["error_category"], l.get("schema")) for l in out["s27_log"]
                   if l["error_category"].startswith("code_")]
        self.assertEqual(decided[-1], ("code_all_given", "g2.m0.u0.n0"))


class TestPayPrecedenceC5(_S27Call):
    PLAN_PAY = ({"key": "p", "text": PAY2, "mandatory": True, "parts": PAY2_PARTS},
                {"key": "n", "text": "What is your notice period?", "mandatory": True})

    def test_a_question_to_the_bot_keeps_the_essential_path(self):
        out = self.run27(ON, (("p", "Before that, what is the salary range for this role?"),
                              ("p", "Six lakhs now and I expect nine."), ("n", "Thirty days.")),
                         lambda q, r: "A A", plan=self.PLAN_PAY)
        # The question-back turn is never read against the parts (S26's / the
        # inherited path owns it); only the next answer is, once.
        self.assertEqual(len(out["readings"]), 1, out["readings"])
        self.assertTrue(out["readings"][0][1].endswith("Six lakhs now and I expect nine."))
        self.assertEqual(out["auto"], [])
        self.assertEqual(out["keys"], ["p", "n"])

    def test_otherwise_the_parts_are_read(self):
        out = self.run27(ON, (("p", "My current CTC is six lakhs."), ("p", "Around nine lakhs."),
                              ("n", "Thirty days.")),
                         lambda q, r: "A A" if "nine" in r else "A M", plan=self.PLAN_PAY)
        self.assertEqual(len(out["auto"]), 1)
        ask = asks(out)["My current CTC is six lakhs."]
        self.assertIn("how much their expected ctc is", ask)
        self.assertNotIn("their current ctc", ask.split(AUTO_MARK)[1].split(".")[0])
        self.assertEqual(out["keys"], ["p", "n"])



class TestShortReplyToAPartAskV2(_S27Call):
    """Review V2: with S27 on, the reply to a part ask that answers it (a
    short yes / no included) is stored asked_answered; a decline, a question
    to the bot and an off-topic line are stored as today."""

    FIRST = "Yes, I have worked night shifts before."

    def outcome(self, profile, reply):
        plan = plan_of(("q4", "q11"))
        out = self.run27(profile, (("q4", self.FIRST), ("q4", reply), ("q11", "Top seller twice.")),
                         lambda q, r: "A A" if "office is fine" in r else "A M", plan=plan)
        return out

    def test_answers_are_stored_answered(self):
        for reply in ("Yes.", "Yes, yes, I do.", "No.", "Sure, no problem.",
                      "Yes, the Koramangala office is fine for me."):
            with self.subTest(reply=reply):
                out = self.outcome(ON, reply)
                self.assertEqual(len(out["auto"]), 1)
                self.assertEqual(out["outcomes"]["q4"], "asked_answered")

    def test_non_answers_are_stored_as_today(self):
        for reply, expected in (("I don't know.", "asked_declined"),
                                ("What is the salary?", "asked_unanswered"),
                                ("I really love biryani, honestly.", "asked_unanswered")):
            with self.subTest(reply=reply):
                self.assertEqual(self.outcome(ON, reply)["outcomes"]["q4"], expected)


class TestResumedLegV3(_S27Call):
    """Review V3: on a restored leg S27 stays out of the key the leg resumed
    at (it may have taken its S26-family ask on the earlier leg, and its parts
    may be new); later keys get S27 as usual."""

    async def coordinator(self, **kwargs):
        state = _default_state(questions=[
            {"key": row["key"], "text": row["text"], "mandatory": row["mandatory"], "hint": None,
             **({"parts": row["parts"]} if "parts" in row else {})}
            for row in self.PLAN27
        ], cursor=1, completed=[self.PLAN27[0]["key"]])
        start = functools.partial(agent_mod._run_native_phone_screening, latency_state={},
                                  **self.COORDINATOR_EXTRA)
        with patch.object(agent_mod, "_run_native_phone_screening", start):
            result = await _make_native_coordinator(
                turn_mode="toolless", state=state, qna_close_window=_qna_window({})[0],
                client=_QnaEventClient(), **kwargs)
        agent, session, state, client, hooks = result
        hooks["latest_assistant"][0] = state.question_at(state.cursor).spoken_text
        hooks["latest_assistant_anchor"][0] = 1
        hooks["assistant_delivery_complete"].clear()
        return result

    def test_the_resume_key_keeps_s26_later_keys_get_s27(self):
        plan = plan_of(("q1", "q3", "q2", "q11"))
        out = self.run27(ON, (("q3", TURN[17]), ("q2", TURN[13]), ("q2", "My monthly target was ten enrolments."),
                              ("q11", "Top seller twice.")),
                         TestOwnerCallReplayed.owner_letters, plan=plan)
        self.assertNotIn(Q["q3"], [q for q, _ in out["readings"]], "the resume key is never read")
        self.assertEqual([q for q, _ in out["readings"]], [Q["q2"]])
        self.assertEqual(len(out["auto"]), 1)
        self.assertEqual(out["keys"], ["q3", "q2", "q11"])


if __name__ == "__main__":
    unittest.main()
