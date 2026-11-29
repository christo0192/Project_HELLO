"""M036 responsive caller: the adversarial review's broken-bot stubs, kept as tests.

Bare Python. Invented generic personas only (no transcript text). Each test is
one way the review showed the caller could make a broken bot look fine, or an
unchanged bot look broken (review MUST-FIX M-1 to M-10 and NICE N1 to N6).
"""
from __future__ import annotations

import asyncio
import tempfile
import types
import unittest

from tests import test_m036_caller_responsive as T
from tools import m036_caller_audit as caudit
from tools import m036_caller_generate as gen
from tools import m036_caller_persona as persona
from tools import m036_caller_responsive as resp
from tools import m036_caller_rig as rig
from tools import m036_caller_validity as val

run = asyncio.run
CONSENT, PLAN = T.CONSENT, T.PLAN


def start(call=None, card=None, backend=None):
    call = call or T.basic_call()
    card = card or T.basic_card(call)
    script = resp.ResponsiveCandidateScript(call, card=card, seed=17, backend=backend)
    bot = T.FakeBot(call)
    bot.hear(run(script.respond(bot.say(CONSENT), bot.server())))
    bot.started = True
    return call, card, script, bot


def ask(script, bot, text, **kw):
    out = [bot.hear(run(script.respond(bot.say(text, **kw), bot.server())))]
    while script.has_pending():
        out.append(bot.hear(run(script.respond(bot.cont(), bot.server()))))
    return out


def answer_q1(script, bot):
    lines = ask(script, bot, PLAN[0][1])
    while script.peek() is not None and script.peek().follows_candidate:
        lines.append(bot.hear(run(script.respond(bot.cont(), bot.server()))))
    bot.commit([line.get("text") for line in lines])


def finish(call, card, script, bot, *, from_key=2):
    for _, question in bot.plan_text[from_key:]:
        if script.hangup:
            break
        bot.commit([line.get("text") for line in ask(script, bot, question)])
    if not script.hangup:
        bot.hear(run(script.respond(bot.say("Do you have any questions for me?"), bot.server())))
        bot.hear(run(script.respond(bot.say("The team can share that. Anything else?"), bot.server())))
    return T.audit_of(call, card, script, bot)


def reworded_reask(times, text="How soon would you be able to join us if selected?", objective=True):
    call, card, script, bot = start()
    answer_q1(script, bot)
    texts = [line.get("text") for line in ask(script, bot, PLAN[1][1])]
    for _ in range(times):
        if script.hangup:
            break
        texts += [line.get("text") for line in ask(script, bot, text, objective=PLAN[1][1] if objective else None)]
    bot.commit(texts)
    return call, card, script, bot


class TestReaskInNewWords(unittest.TestCase):
    """M-1 (challenge M3/M4): a re-ask is a re-ask whatever its wording."""

    def test_d1_reworded_reask_three_times_raises_the_code(self):
        call, card, script, bot = reworded_reask(3)
        audit = finish(call, card, script, bot)
        self.assertIn("bot_reask_after_answer", audit["failure_codes"])
        self.assertGreaterEqual(script.counters["bot_reask_after_answer"].get("q2", 0), 2)
        replies = [r for r in script.lines if r.get("loop_reply")]
        self.assertTrue(replies)
        self.assertTrue(all("not sure" not in r["text"].lower() for r in script.lines if r.get("answer_key") == "q2"))

    def test_d1_reworded_reask_without_an_objective_is_still_a_reask(self):
        # Deterministic OFF has no snapshot: the server key and the slot words decide.
        call, card, script, bot = reworded_reask(2, objective=False)
        audit = finish(call, card, script, bot)
        self.assertIn("bot_reask_after_answer", audit["failure_codes"])

    def test_d2_reworded_loop_is_the_bots_failure_never_an_invalid_run(self):
        call, card, script, bot = reworded_reask(14)
        audit = finish(call, card, script, bot)
        self.assertTrue({"caller_lost_patience", "caller_exhausted_by_bot_loop"} & set(audit["failure_codes"]),
                        audit["failure_codes"])
        self.assertIn("bot_reask_after_answer", audit["failure_codes"])
        self.assertNotEqual(audit["confidence"], "invalid")

    def test_d2b_plan_worded_loop_is_still_caught(self):
        call, card, script, bot = reworded_reask(14, text=PLAN[1][1])
        audit = finish(call, card, script, bot)
        self.assertIn("bot_reask_after_answer", audit["failure_codes"])
        self.assertIn("caller_lost_patience", audit["failure_codes"])

    def test_d4_repair_after_a_clean_answer_is_counted(self):
        call, card, script, bot = start()
        answer_q1(script, bot)
        texts = [line.get("text") for line in ask(script, bot, PLAN[1][1])]
        for _ in range(2):
            texts += [line.get("text") for line in
                      ask(script, bot, "Sorry, I didn't catch that. What is your notice period?")]
        bot.commit(texts)
        audit = finish(call, card, script, bot)
        self.assertIn("bot_repair_after_answer", audit["failure_codes"])
        self.assertEqual(script.counters["bot_repair_after_answer"], {"q2": 2})

    def test_a_missing_part_followup_proven_by_text_is_not_a_reask(self):
        call, card, script, bot = start()
        answer_q1(script, bot)
        texts = [line.get("text") for line in ask(script, bot, PLAN[1][1])]
        texts += [line.get("text") for line in ask(script, bot, "Could you join earlier than that if needed?",
                                                   objective=PLAN[1][1])]
        bot.commit(texts)
        self.assertEqual(script.counters["bot_reask_after_answer"], {})
        # Asked a second time it IS a re-ask (the facet was already asked).
        call, card, script, bot = start()
        answer_q1(script, bot)
        ask(script, bot, PLAN[1][1])
        ask(script, bot, "Could you join earlier than that if needed?", objective=PLAN[1][1])
        ask(script, bot, "Could you join earlier than that if needed?", objective=PLAN[1][1])
        self.assertEqual(script.counters["bot_reask_after_answer"], {"q2": 1})

    def test_a_missing_part_of_a_compound_plan_question_is_a_followup(self):
        # Provider ON finding: the plan question has two parts; the candidate
        # answered one; the bot asks for the other. That is no re-ask.
        plan = [("q1", "Tell me about your recent role."),
                ("q2", "What is your expected annual CTC, and how open are you to negotiating it?"),
                ("q3", "Are you living in Pune now, or would you be relocating?"),
                ("q4", "Which courses did you sell, and have you sold tech courses before?")]
        call = T.make_call([(CONSENT, "Yes.", True), (plan[0][1], "I sell online courses to adults.", False),
                            (plan[1][1], "I am expecting six lakhs.", False),
                            (plan[2][1], "I live in Nashik with my family.", False),
                            (plan[3][1], "Mostly language courses for students.", False)], plan=plan)
        script = resp.ResponsiveCandidateScript(call, card=persona.deterministic_card(call), seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(plan[0][1]), bot.server())))["text"]])
        for key, question, followup in (("q2", plan[1][1], "Thanks. And how open would you be to negotiating that "
                                                           "expected CTC?"),
                                        ("q3", plan[2][1], "Thanks. Would you be willing to move to Pune?"),
                                        ("q4", plan[3][1], "And do you have any experience selling tech courses?")):
            bot.hear(run(script.respond(bot.say(question), bot.server())))
            bot.hear(run(script.respond(bot.say(followup), bot.server())))
            self.assertEqual(script.counters["bot_reask_after_answer"], {}, (key, script.journal[-1]))
            bot.commit(["x"])
        # The same follow-up a second time is a re-ask.
        bot.cursor = 3
        run(script.respond(bot.say("And do you have any experience selling tech courses?"), bot.server()))
        self.assertEqual(script.counters["bot_reask_after_answer"], {"q4": 1})

    def test_n1_the_bots_plan_never_excuses_a_plan_worded_reask(self):
        call, card, script, bot = start()
        answer_q1(script, bot)
        ask(script, bot, PLAN[1][1])
        turn = val.BotTurn(heard="And your notice period, please?", full="And your notice period, please?",
                           server_key="q2", keys=bot.keys, plan_text=bot.plan_text,
                           snapshot_fallback="Is that negotiable at all?")
        run(script.respond(turn, bot.server()))
        self.assertEqual(script.counters["bot_reask_after_answer"], {"q2": 1})

    def test_a_reworded_question_names_its_key_from_slot_words(self):
        call = T.basic_call()
        slots = persona.slot_keys(call)
        turn = val.BotTurn(heard="How soon would you be able to join us?", full="", server_key="q3",
                           keys=("q1", "q2", "q3", "q4"), plan_text=tuple(PLAN))
        intents, _ = val.classify(turn, {}, slot_keys=slots)
        self.assertEqual((intents[-1].key, intents[-1].signal), ("q2", "slot_words"))


class TestCutQuestion(unittest.TestCase):
    """M-2 (challenge M2): a question cut before its topic is never answered."""

    def cut(self, heard, objective=True):
        call, card, script, bot = start()
        answer_q1(script, bot)
        line = bot.hear(run(script.respond(bot.say(PLAN[1][1], heard=heard, lost=True,
                                                   objective=PLAN[1][1] if objective else None), bot.server())))
        return call, card, script, bot, line

    def test_d3_partial_cuts_get_a_repeat_request(self):
        for heard in ("Could you tell me your", "And what is", "What is your", "What is your notice"):
            for objective in (True, False):
                call, card, script, bot, line = self.cut(heard, objective)
                self.assertEqual(line["decision_reason"], "unheard_question", (heard, objective, line))
                self.assertEqual(line["line_state"], "generated")
                texts = [x.get("text") for x in ask(script, bot, PLAN[1][1])]
                self.assertIn("Thirty days", " ".join(t or "" for t in texts))
                bot.commit(texts)
                audit = finish(call, card, script, bot)
                self.assertEqual(audit["unheard_question_answered"], 0, (heard, objective))

    def test_a_fully_played_question_with_a_lost_tail_is_answered(self):
        call, card, script, bot = start()
        answer_q1(script, bot)
        text = PLAN[1][1] + " And one more"
        line = run(script.respond(bot.say(text, heard=PLAN[1][1], lost=True), bot.server()))
        self.assertEqual(line["decision_reason"], "recorded_answer_same_key")

    def test_the_audit_reclassifies_heard_words_on_its_own(self):
        # A journal that claims the question was heard, while the heard words
        # are only "What is your": the audit still counts the answer.
        call = T.basic_call()
        card = T.basic_card(call)
        journal = [{"n": 1, "lost_audio": True, "heard_question": True, "full_question": True,
                    "heard_text": "What is your", "full_text": PLAN[1][1], "line_state": "recorded",
                    "answer_key": "q2", "reason": "recorded_answer_same_key"}]
        audit = caudit.audit_responsive(call, trace=[], ledger={"boundaries": [], "items": []}, lines=[],
                                        accounted=[], journal=journal, summary={"counters": {}}, card=card)
        self.assertEqual(audit["unheard_question_answered"], 1)
        self.assertIn("unheard_question_answered", audit["failure_codes"])


class TestCallersOwnRepeatRequest(unittest.TestCase):
    """M-3: the bot honouring the caller's own repeat request is no re-ask."""

    def test_d8_requested_repeat_is_permitted(self):
        call, card, script, bot = start()
        answer_q1(script, bot)
        texts = [line.get("text") for line in ask(script, bot, PLAN[1][1])]
        rep = bot.hear(run(script.respond(bot.say("And is that notice period negotiable at all?", heard="",
                                                  lost=True), bot.server())))
        self.assertEqual(rep["decision_reason"], "unheard_question")
        again = bot.hear(run(script.respond(bot.say("Sure. What is your notice period, and is it negotiable?"),
                                            bot.server())))
        self.assertFalse(again["text"].startswith(("Like I said", "As I said", "I already")), again)
        self.assertFalse(again.get("loop_reply"))
        texts += [rep.get("text"), again.get("text")]
        bot.commit(texts)
        audit = finish(call, card, script, bot)
        self.assertEqual(script.counters["bot_reask_after_answer"], {})
        self.assertNotIn("bot_reask_after_answer", audit["failure_codes"])

    def test_a_passed_repeat_request_is_not_needed_not_said_late(self):
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[1][1], "Sorry, I missed you there, come again?", False),
                            (PLAN[1][1], "Thirty days.", False), (PLAN[2][1], "Four lakhs.", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.commit(["(skipped)"])  # the bot moves past q2
        line = run(script.respond(bot.say(PLAN[2][1]), bot.server()))
        reasons = {r["reason"] for r in script.accounted}
        self.assertIn("not_needed:passed_repeat_request", reasons)
        self.assertNotIn("come again", (line.get("text") or "").lower())

    def test_a_request_or_question_never_marks_a_key_answered(self):
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[1][1], "Can you say that again please?", False), (None, "Thirty days.", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.hear(run(script.respond(bot.say(PLAN[1][1]), bot.server())))
        self.assertNotIn("q2", script.content_keys)


class TestKeyScopedDelivery(unittest.TestCase):
    """M-4: a quote counts as said only on its own key (or its own turn)."""

    def test_a_number_said_on_another_key_does_not_deliver_a_quote(self):
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[2][1], "Four lakhs now, six lakhs with incentives.", False),
                            (PLAN[3][1], "I am expecting six lakhs.", False)])
        t3, t4 = T.turn_of(call, "Four lakhs"), T.turn_of(call, "expecting")
        card = {"facts": [{"id": "F3", "slot": "expected_ctc", "value": "six lakhs",
                           "evidence": [{"turn": t4, "quote": "expecting six lakhs"}]}],
                "answers": {"q3": {"points": [{"id": "A3", "evidence": [{"turn": t3, "quote": "Four lakhs"}]}]}},
                "consent": {"value": "granted", "evidence": []}}
        card, _ = persona.verify_card(card, call)
        card["style"] = persona.measure_style(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.commit([])  # q2 not asked
        bot.hear(run(script.respond(bot.say(PLAN[2][1]), bot.server())))
        self.assertEqual([q[0] for q in script._undelivered_quotes("q4")], ["F3"])

    def test_a_line_carrying_another_keys_fact_never_answers_this_key(self):
        # Under the expected-pay question the candidate corrects CURRENT pay:
        # the card files that turn on current pay, so a second expected ask
        # is no re-ask (det OFF finding on a real call, invented words here).
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[2][1], "Four lakhs.", False),
                            (PLAN[3][1], "No no, my fixed part is three lakhs.", False)])
        t3, t4 = T.turn_of(call, "Four lakhs"), T.turn_of(call, "my fixed part")
        card = {"facts": [{"id": "F2", "slot": "current_ctc", "value": "three lakhs",
                           "evidence": [{"turn": t4, "quote": "No no, my fixed part is three lakhs"}]}],
                "answers": {"q4": {"points": [{"id": "A4", "evidence": [
                    {"turn": t4, "quote": "No no, my fixed part is three lakhs"}]}]}},
                "consent": {"value": "absent", "evidence": []}}
        card, report = persona.verify_card(card, call)
        self.assertEqual(report["facts_dropped"], 0, report)
        card["style"] = persona.measure_style(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.commit([])
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[2][1]), bot.server())))["text"]])
        bot.hear(run(script.respond(bot.say(PLAN[3][1]), bot.server())))
        self.assertNotIn("q4", script.content_keys)
        again = run(script.respond(bot.say(PLAN[3][1]), bot.server()))
        self.assertEqual(script.counters["bot_reask_after_answer"], {})
        self.assertFalse((again.get("text") or "").startswith(("Like I said", "As I said")))

    def test_deterministic_off_gate_flags_codes_only_the_responsive_mode_raised(self):
        recorded = [{"source_id": "s", "seed": 17, "variant": "off", "audit": {"lost_turn_ids": [3]}}]
        responsive = [{"source_id": "s", "seed": 17, "variant": "off", "audit": {"lost_turn_ids": [3]},
                       "responsive_audit": {"failure_codes": ["bot_reask_after_answer"]}}]
        gate = caudit.responsive_only_codes(responsive, recorded)
        self.assertEqual(gate["status"], "FAIL")
        self.assertEqual(gate["codes"], {"bot_reask_after_answer": 1})
        same = [dict(responsive[0], responsive_audit={"failure_codes": []})]
        self.assertEqual(caudit.responsive_only_codes(same, recorded)["status"], "PASS")


class TestInPlaceFidelity(unittest.TestCase):
    """M-5: a late or prefixed recorded line is not a faithful replay."""

    def test_late_additions_are_not_in_place(self):
        call, card = T.basic_call(), None
        card = T.basic_card(call)
        script, bot = run(T.converse(call, card, "skip_q2"))
        audit = T.audit_of(call, card, script, bot)
        fid = audit["fidelity_inputs"]
        self.assertGreaterEqual(fid["late_recorded"], 1)
        self.assertLess(fid["recorded_in_place_non_gate"], fid["recorded_played_non_gate"])
        self.assertLess(fid["F_in_place"], fid["F_source"])
        symptoms = caudit.symptoms(call, {"trace": bot.trace, "audit": {}})
        self.assertGreaterEqual(symptoms["late_additions"], 1)

    def test_a_short_late_fact_survives_a_merged_turn(self):
        # STT merges the reply and the late addition into one turn; the
        # unchanged audit only finds a short fact at the start or end of a
        # turn, so the late facts must END it (review M-4 follow-up).
        from tools.m036_simulator_audit import _contains
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[1][1], "I am serving notice now, my last day is near.", False),
                            (None, "Thirty days.", False), (PLAN[2][1], "Four lakhs per annum.", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.commit([])  # the bot moves past q2 before its answer
        spoken = [x.get("text") for x in ask(script, bot, PLAN[2][1])]
        merged = " ".join(spoken)
        self.assertTrue(_contains(merged, "Thirty days."), spoken)
        self.assertTrue(_contains(merged, "Four lakhs per annum."), spoken)

    def test_a_late_group_ends_at_its_first_short_fact(self):
        from tools.m036_simulator_audit import _contains
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[1][1], "Thirty days.", False),
                            (None, "and I could try to join a little earlier if the manager agrees to it", False),
                            (PLAN[2][1], "Four lakhs per annum.", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.commit([])
        first = " ".join(x.get("text") for x in ask(script, bot, PLAN[2][1]))
        self.assertTrue(_contains(first, "Thirty days."), first)
        # The reply to the current question is still its recorded answer.
        self.assertIn("Four lakhs per annum.", first)
        self.assertNotIn("not sure", first.lower())
        # The simulator asks for a split continuation next: the leftover of
        # the passed key waits for the bot instead of re-merging the turn.
        more = run(script.respond(bot.cont(), bot.server()))
        self.assertFalse((more.get("text") or "").strip(), more)
        second = " ".join(x.get("text") or "" for x in ask(script, bot, "Thanks. Anything else on that?"))
        self.assertIn("join a little earlier", first + " " + second)

    def test_the_replys_own_continuation_comes_before_the_late_fact(self):
        from tools.m036_simulator_audit import _contains
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            (PLAN[1][1], "Thirty days.", False), (PLAN[2][1], "Four lakhs per annum.", False),
                            (None, "plus a small monthly incentive on top", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        bot.commit([])
        lines = ask(script, bot, PLAN[2][1])
        while script.peek() is not None and script.peek().follows_candidate:
            more = bot.hear(run(script.respond(bot.cont(), bot.server())))
            if not (more.get("text") or "").strip():
                break
            lines.append(more)
        merged = " ".join(x.get("text") or "" for x in lines)
        self.assertTrue(_contains(merged, "Thirty days."), merged)
        self.assertEqual(lines[-1]["decision_reason"], "late_addition")

    def test_unchanged_bot_is_fully_in_place(self):
        call = T.basic_call()
        card = T.basic_card(call)
        script, bot = run(T.converse(call, card))
        fid = T.audit_of(call, card, script, bot)["fidelity_inputs"]
        self.assertEqual(fid["F_in_place"], 1.0)
        self.assertEqual(caudit.in_place(call, bot.trace)["in_place"], fid["recorded_in_place_non_gate"])


PLAN2 = [("q1", "Tell me about yourself."), ("q2", "Are you okay with working day shifts?"),
         ("q3", "Which city do you live in?"), ("q4", "Can you relocate to another city?")]


class TestNotNeededOnTheLedgerAlone(unittest.TestCase):
    """M-6: a dropped short answer must be in the final ledger, card or not."""

    def crafted(self, answer, key_index, stored=""):
        spec = [(CONSENT, "Yes.", True), (PLAN2[0][1], "I sell courses online for working people.", False)]
        for i, (_, q) in enumerate(PLAN2[1:], start=1):
            spec.append((q, answer if i == key_index else "Yes.", False))
        call = T.make_call(spec, plan=PLAN2)
        card = persona.deterministic_card(call)
        fact = next(f for f in call.facts if f.text == answer)
        ledger = {"items": [], "cursor": len(PLAN2),
                  "boundaries": [{"question_key": q[0], "turns": (
                      [{"speaker": "candidate", "text": stored}] if stored and q[0] == fact.question_key else [])}
                      for q in PLAN2]}
        accounted = [{"source_turn_id": fact.turn_id, "reason": "not_needed:already_stored"}]
        return caudit.audit_responsive(call, trace=[], ledger=ledger, lines=[], accounted=accounted, journal=[],
                                       summary={"counters": {}}, card=card)

    def test_d7_lost_short_answers_are_unjustified(self):
        for answer, index in (("No.", 1), ("Yes, okay.", 1), ("Pune.", 2), ("No, I can't relocate.", 3),
                              ("Only night shifts.", 1)):
            audit = self.crafted(answer, index)
            self.assertIn("unjustified_not_needed", audit["failure_codes"], answer)

    def test_a_short_answer_stored_on_its_key_is_justified(self):
        audit = self.crafted("Pune.", 2, stored="Pune, near the station.")
        self.assertNotIn("unjustified_not_needed", audit["failure_codes"])

    def test_a_control_line_needs_no_ledger(self):
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "Hello? Can you hear me?", False)])
        fact = call.facts[-1]
        audit = caudit.audit_responsive(call, trace=[], ledger={"items": [], "boundaries": []}, lines=[],
                                        accounted=[{"source_turn_id": fact.turn_id,
                                                    "reason": "not_needed:passed_control"}],
                                        journal=[], summary={"counters": {}}, card=persona.deterministic_card(call))
        self.assertNotIn("unjustified_not_needed", audit["failure_codes"])


class TestModelGuards(unittest.TestCase):
    """M-7: polarity flips, bot-sourced names and recombined numbers."""

    def guard(self, text, quotes, bot="", kind="answer", ids=None):
        return gen.guard({"text": text, "fact_ids": ids if ids is not None else list(quotes), "kind": kind},
                         request_kind="ask", cited_quotes=quotes, bot_turn=bot, target_words=8, recent=[])

    def test_d6_polarity_flip_is_rejected(self):
        self.assertEqual(self.guard("Yes, I can relocate, that is fine.", {"F9": ["I cannot relocate right now"]},
                                    "Are you open to relocating?")[1], "G11")
        self.assertIsNone(self.guard("No, I cannot relocate right now.", {"F9": ["I cannot relocate right now"]})[1])
        self.assertEqual(self.guard("No, I can relocate.", {"F9": ["I can relocate easily"]})[1], "G11")

    def test_d6b_number_recombination_is_rejected(self):
        self.assertEqual(self.guard("Yes, I can join in fifteen days.",
                                    {"F1": ["Thirty days, fifteen days notice served"]})[1], "G3")
        self.assertIsNone(self.guard("It is thirty days.", {"F1": ["Thirty days"]})[1])

    def test_d6c_a_name_only_the_bot_said_is_rejected(self):
        self.assertEqual(self.guard("Yes, I worked at Infosys in Pune.", {"F1": ["thirty days"]},
                                    "Did you work at Infosys in Pune?")[1], "G8")

    def test_guard_version_moved(self):
        self.assertNotEqual(gen.GUARD_VERSION, "guard-v2")


class TestCtcSwapCard(unittest.TestCase):
    """M-8: a current-pay correction is never an expected-CTC fact."""

    def test_fixed_pay_correction_under_the_expected_question_is_dropped(self):
        for word in ("fixed", "fake"):
            call = T.make_call([(PLAN[2][1], "Four lakhs.", False),
                                (PLAN[3][1], f"No no, the {word} part is three point five.", False)])
            b = call.facts[-1].turn_id
            card = {"facts": [{"id": "F1", "slot": "expected_ctc", "value": "three point five",
                               "evidence": [{"turn": b, "quote": f"No no, the {word} part is three point five"}]}]}
            out, report = persona.verify_card(card, call)
            self.assertEqual(out["facts"], [], word)
            self.assertEqual(report["dropped"][0]["rule"], "T8", word)
            # The quote may be only the tail of the correcting turn.
            tail = {"facts": [{"id": "F2", "slot": "expected_ctc", "value": "three point five",
                               "evidence": [{"turn": b, "quote": f"the {word} part is three point five"}]}]}
            out, report = persona.verify_card(tail, call)
            self.assertEqual(out["facts"], [], word)
            self.assertEqual(report["dropped"][0]["rule"], "T8", word)

    def test_a_current_pay_restated_under_the_expected_question_stays_current(self):
        call = T.make_call([(PLAN[2][1], "Four lakhs.", False),
                            ("Got it, five fixed. " + PLAN[3][1], "Five lakhs I said. That is my fixed.", False)])
        b = call.facts[-1].turn_id
        current = {"facts": [{"id": "F1", "slot": "current_ctc", "value": "Five lakhs I said",
                              "evidence": [{"turn": b, "quote": "Five lakhs I said. That is my fixed"}]}]}
        self.assertEqual(len(persona.verify_card(current, call)[0]["facts"]), 1)
        expected = {"facts": [dict(current["facts"][0], slot="expected_ctc")]}
        self.assertEqual(persona.verify_card(expected, call)[1]["dropped"][0]["rule"], "T8")

    def test_an_expected_answer_with_fixed_stays(self):
        call = T.make_call([(PLAN[3][1], "Seven lakhs fixed would be good.", False)])
        b = call.facts[-1].turn_id
        card = {"facts": [{"id": "F1", "slot": "expected_ctc", "value": "Seven lakhs",
                           "evidence": [{"turn": b, "quote": "Seven lakhs fixed would be good"}]}]}
        self.assertEqual(len(persona.verify_card(card, call)[0]["facts"]), 1)

    def test_no_cue_needs_the_bot_to_have_asked_that_slot(self):
        call = T.make_call([(PLAN[1][1], "Thirty days.", False), (None, "And five lakhs.", False)])
        b = call.facts[-1].turn_id
        card = {"facts": [{"id": "F1", "slot": "expected_ctc", "value": "five lakhs",
                           "evidence": [{"turn": b, "quote": "five lakhs"}]}]}
        self.assertEqual(persona.verify_card(card, call)[1]["dropped"][0]["rule"], "T8")


class TestRigPath(unittest.TestCase):
    """M-10: rig cards skip control lines; the rig run is audited."""

    def scenario(self):
        line = types.SimpleNamespace
        behaviour = types.SimpleNamespace(barge_offset=None)
        return types.SimpleNamespace(
            name="synthetic_control_first", source_sha256="0" * 64, digest=lambda: "0" * 64, limitations=(),
            questions=[{"key": "role", "text": "Tell me about your recent role.", "mandatory": True},
                       {"key": "notice", "text": "What is your notice period?", "mandatory": True}],
            lines=[line(question_key="role", text="I sell online courses to adults.", source_turn=1,
                        behaviour=behaviour, role="answer"),
                   line(question_key="notice", text="Sorry, can you repeat?", source_turn=2, behaviour=behaviour,
                        role="request"),
                   line(question_key="notice", text="Thirty days.", source_turn=3, behaviour=behaviour,
                        role="answer")])

    def test_a_control_line_is_never_a_slot_fact_or_point(self):
        card = rig.invented_card(self.scenario())
        quotes = [ev["quote"] for f in card["facts"] for ev in f["evidence"]]
        quotes += [ev["quote"] for row in card["answers"].values() for p in row["points"] for ev in p["evidence"]]
        self.assertNotIn("Sorry, can you repeat?", quotes)
        self.assertIn("Thirty days.", quotes)

    def test_rig_audit_runs_the_responsive_audit_on_the_rig_ledger(self):
        scenario = self.scenario()
        call = rig.rig_call(scenario)
        card = rig.invented_card(scenario)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        script._not_needed(call.facts[2], "already_stored")
        audit = rig.rig_responsive_audit(script, call=call, boundaries=[
            {"question_key": "role", "turns": [{"speaker": "candidate", "text": "I sell online courses to adults."}]},
            {"question_key": "notice", "answer_text": ""}])
        self.assertIn("unjustified_not_needed", audit["failure_codes"])


class TestNice(unittest.TestCase):
    def test_n2_mismatch_counts_on_the_primary_question_only(self):
        turn = val.BotTurn(heard="What is your current yearly CTC? And what is your notice period?", full="",
                           server_key="q2", keys=("q1", "q2", "q3", "q4"), plan_text=tuple(PLAN),
                           snapshot_objective=PLAN[1][1])
        _, signals = val.classify(turn, {})
        self.assertFalse(signals["text_objective_mismatch"])
        self.assertTrue(signals["secondary_objective_mismatch"])

    def test_n3_a_bare_yes_never_answers_a_wh_question(self):
        call = T.make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses to adults.", False),
                            ("Could you start by next month?", "Yeah.", False)])
        t = call.facts[-1].turn_id
        card = {"facts": [{"id": "F1", "slot": "notice_period", "value": "Yeah",
                           "evidence": [{"turn": t, "quote": "Yeah"}]}], "consent": {"value": "granted",
                                                                                   "evidence": []}}
        card, _ = persona.verify_card(card, call)
        card["style"] = persona.measure_style(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = T.FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        script.done.add(t)  # the recorded line is gone
        line = run(script.respond(bot.say(PLAN[1][1]), bot.server()))
        self.assertNotEqual((line.get("text") or "").strip(" ."), "Yeah")

    def test_n3_a_bare_yes_answers_a_yes_no_clause_inside_a_question(self):
        intent = lambda s: val.Intent("ask", "q2", sentence=s)  # noqa: E731
        fits = resp.ResponsiveCandidateScript._quote_fits
        self.assertTrue(fits("Yeah", intent("What is your notice period, and would you be able to start by the 10th?")))
        self.assertTrue(fits("Yeah", intent("Are you okay with day shifts?")))
        self.assertFalse(fits("Yeah", intent("What is your notice period?")))
        self.assertFalse(fits("Yeah", intent("Could you tell me your notice period?")))
        self.assertTrue(fits("Thirty days", intent("What is your notice period?")))

    def test_n6_cache_fallback_never_exposes_a_partial_file(self):
        with tempfile.TemporaryDirectory() as temp:
            cache = gen.PublishOnceCache(temp)
            orig = gen.os.link

            def no_link(*a, **k):
                raise OSError("no hard links here")
            gen.os.link = no_link
            try:
                first = cache.publish("cd" * 32, {"value": "a"})
                second = cache.publish("cd" * 32, {"value": "b"})
            finally:
                gen.os.link = orig
            self.assertEqual(first, {"value": "a"})
            self.assertEqual(second, {"value": "a"})
            self.assertEqual(cache.get("cd" * 32), {"value": "a"})

    def test_n6_model_unavailable_lowers_confidence(self):
        call = T.basic_call()
        card = T.basic_card(call)
        script, bot = run(T.converse(call, card))
        summary = script.summary()
        summary["counters"]["guard_rejections"] = {"model_unavailable": 1}
        audit = caudit.audit_responsive(call, trace=bot.trace, ledger=bot.ledger(), lines=script.lines,
                                        accounted=script.accounted, journal=script.journal, summary=summary,
                                        card=card)
        self.assertEqual(audit["model_unavailable"], 1)
        self.assertEqual(audit["confidence"], "low")


if __name__ == "__main__":
    unittest.main()
