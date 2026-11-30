"""M036 responsive caller: classifier, facts card, generator, decider, audits.

Bare Python. Invented generic personas only (no transcript text). A small
fake bot (``FakeBot``) asks the plan, stores boundaries like the strict API,
and can inject the seeded bot defects of design challenge M10; each defect
must raise its named failure code while a clean bot raises none.
"""
from __future__ import annotations

import ast
import asyncio
import json
from pathlib import Path
import tempfile
import threading
import types
import unittest

from tools import m036_caller_audit as caudit
from tools import m036_caller_generate as gen
from tools import m036_caller_persona as persona
from tools import m036_caller_responsive as resp
from tools import m036_caller_validity as val
from tools import m036_phone_simulator as sim

VOICE = Path(__file__).resolve().parents[1]
CONSENT = "This call is recorded so the hiring team can review it. Is it okay to continue?"
PLAN = [("q1", "To start, could you tell me a little about yourself and your recent role?"),
        ("q2", "What is your notice period?"),
        ("q3", "What is your current yearly CTC?"),
        ("q4", "What is your expected annual CTC for this role?")]


def make_call(candidate_lines, *, plan=PLAN, session="00000000-0000-4000-8000-0000000c0001"):
    """``candidate_lines``: list of (bot text or None, candidate text, gate)."""
    turns, i = [], 0
    for bot, text, gate in candidate_lines:
        if bot is not None:
            turns.append({"i": i, "speaker": "bot", "gate": gate, "text": bot})
            i += 1
        turns.append({"i": i, "speaker": "candidate", "gate": gate, "text": text})
        i += 1
    value = {"session_id": session, "started_ist": "2026-11-01 10:00",
             "plan": {"question_count": len(plan),
                      "questions": [{"key": k, "text": t, "mandatory": True} for k, t in plan]},
             "progress": [], "turns": turns}
    return sim.parse_source(value, "0" * 64)


def basic_call():
    return make_call([
        (CONSENT, "Yes, sure.", True),
        (PLAN[0][1], "I have worked in inside sales for three years selling online courses.", False),
        (None, "Mostly to working professionals.", False),
        (PLAN[1][1], "Thirty days, but it is negotiable.", False),
        (PLAN[2][1], "Four lakhs per annum.", False),
        (PLAN[3][1], "I am expecting six lakhs.", False),
        ("Do you have any questions for me?", "What are the working hours?", False),
    ])


def turn_of(call, needle):
    return next(f.turn_id for f in call.facts if needle in f.text)


def basic_card(call):
    t2, t3, t4, t1 = (turn_of(call, "Thirty"), turn_of(call, "Four"), turn_of(call, "expecting"),
                      turn_of(call, "inside sales"))
    card = {"schema": persona.CARD_SCHEMA, "source_id": call.source_id, "source_sha256": call.source_sha256,
            "facts": [
                {"id": "F1", "slot": "notice_period", "value": "thirty days", "flags": {"negotiable": True},
                 "evidence": [{"turn": t2, "quote": "Thirty days, but it is negotiable"}]},
                {"id": "F2", "slot": "current_ctc", "value": "four lakhs",
                 "evidence": [{"turn": t3, "quote": "Four lakhs per annum"}]},
                {"id": "F3", "slot": "expected_ctc", "value": "six lakhs",
                 "evidence": [{"turn": t4, "quote": "expecting six lakhs"}]},
                {"id": "F4", "slot": "years_experience", "value": "three years",
                 "evidence": [{"turn": t1, "quote": "inside sales for three years"}]}],
            "answers": {"q1": {"points": [{"id": "A1", "evidence": [
                {"turn": t1, "quote": "I have worked in inside sales for three years selling online courses"}]}]}},
            "asked": [], "consent": {"value": "granted", "evidence": [{"turn": turn_of(call, "Yes, sure"),
                                                                         "quote": "Yes, sure"}]},
            "callback": {"asked": False, "when": None, "evidence": []},
            "withdrawal": {"withdrew": False, "evidence": []}, "style": persona.measure_style(call)}
    verified, report = persona.verify_card(card, call)
    assert report["facts_dropped"] == 0, report
    return verified


class FakeBot:
    """Asks the plan in order and stores boundaries like the strict API."""

    def __init__(self, call):
        self.call = call
        self.keys = tuple(q.key for q in call.questions)
        self.plan_text = tuple((q.key, q.text) for q in call.questions)
        self.cursor = 0
        self.started = False
        self.trace, self.items, self.boundaries = [], [], []

    @property
    def key(self):
        return self.keys[self.cursor] if self.started and self.cursor < len(self.keys) else None

    def say(self, text, *, heard=None, lost=False, objective=None, pace="after_bot_turn"):
        self.trace.append({"kind": "bot_line", "text": text})
        return val.BotTurn(heard=text if heard is None else heard, full=text,
                           phase="screening" if self.started else "gate", server_key=self.key, keys=self.keys,
                           plan_text=self.plan_text, snapshot_objective=objective, pace=pace, lost_audio=lost)

    def cont(self):
        return val.BotTurn(heard="", full="", phase="screening" if self.started else "gate", server_key=self.key,
                           keys=self.keys, plan_text=self.plan_text, pace="split_continuation")

    def hear(self, line):
        if line.get("defer"):
            return line
        self.trace.append({"kind": "candidate", "phase": "screening" if self.started else "gate",
                           "server_key": self.key, **line})
        if line.get("text"):
            self.items.append({"speaker": "candidate", "text": line["text"]})
        return line

    def commit(self, texts, covered=()):
        key = self.keys[self.cursor]
        self.boundaries.append({"question_key": key, "covered_question_keys": list(covered),
                                "turns": [{"speaker": "candidate", "text": t} for t in texts if t]})
        self.cursor += 1

    def ledger(self):
        return {"items": self.items, "boundaries": self.boundaries, "cursor": self.cursor}

    def server(self):
        return caudit.server_view(self.ledger())


async def converse(call, card, defect=None, *, seed=17, backend=None):
    script = resp.ResponsiveCandidateScript(call, card=card, seed=seed, backend=backend)
    bot = FakeBot(call)
    bot.hear(await script.respond(bot.say(CONSENT), bot.server()))
    bot.started = True
    for key, question in bot.plan_text:
        if script.hangup:
            break
        if defect == "skip_q2" and key == "q2":
            bot.cursor += 1
            continue
        if defect == "cut_question" and key == "q2":
            line = bot.hear(await script.respond(bot.say(question, heard="", lost=True), bot.server()))
            assert line.get("generated_kind") == "template", line
        objective = question if defect == "objective_mismatch" and key == "q2" else None
        spoken = PLAN[2][1] if defect == "objective_mismatch" and key == "q2" else question
        if defect == "sayback_unsaid" and key == "q3":
            spoken = "You mentioned your notice is ninety days. " + question
        line = bot.hear(await script.respond(bot.say(spoken, objective=objective), bot.server()))
        answers = [line.get("text")]
        while script.has_pending() or (script.peek() is not None and script.peek().follows_candidate
                                       and line.get("line_state") == "recorded"):
            line = bot.hear(await script.respond(bot.cont(), bot.server()))
            answers.append(line.get("text"))
        if defect == "reask_new_words" and key == "q2":
            line = bot.hear(await script.respond(bot.say("And your notice period, please?"), bot.server()))
            answers.append(line.get("text"))
        if defect == "presence_after_answer" and key == "q2":
            bot.hear(await script.respond(bot.say("Are you still there?"), bot.server()))
        if defect == "loop" and key == "q2":
            for _ in range(14):
                if script.hangup:
                    break
                line = bot.hear(await script.respond(bot.say("Sorry, could you repeat that?"), bot.server()))
        if defect == "drop_first" and key == "q2":
            answers = []
            line = bot.hear(await script.respond(bot.say("What is your notice period, please?"), bot.server()))
            answers.append(line.get("text"))
        if defect == "wrong_sayback_filed_here" and key == "q3":
            line = bot.hear(await script.respond(bot.say("You said sixty days notice, right?"), bot.server()))
            answers.append(line.get("text"))
        if defect == "skip_q2" and key == "q3":
            # The late addition the candidate makes about q2 lands here.
            line = bot.hear(await script.respond(bot.say("Okay. " + question), bot.server()))
            answers.append(line.get("text"))
        bot.commit(answers)
    if not script.hangup:
        bot.hear(await script.respond(bot.say("Do you have any questions for me?"), bot.server()))
        bot.hear(await script.respond(bot.say("The team can share that. Anything else?"), bot.server()))
    return script, bot


def audit_of(call, card, script, bot):
    return caudit.audit_responsive(call, trace=bot.trace, ledger=bot.ledger(), lines=script.lines,
                                   accounted=script.accounted, journal=script.journal, summary=script.summary(),
                                   card=card)


def run(coro):
    return asyncio.run(coro)


class TestClassifier(unittest.TestCase):
    def turn(self, text, key="q2", **kw):
        return val.BotTurn(heard=text, full=text, phase="screening", server_key=key, keys=("q1", "q2", "q3", "q4"),
                           plan_text=tuple(PLAN), **kw)

    def kinds(self, text, **kw):
        intents, signals = val.classify(self.turn(text, **kw), {}, delivered_by_key={"q2": ["thirty days"]})
        return [(i.kind, i.key) for i in intents], signals

    def test_every_intent_from_invented_bot_lines(self):
        self.assertEqual(self.kinds("What is your notice period?")[0], [("ask", "q2")])
        self.assertEqual(self.kinds("Are you still there?")[0], [("presence", None)])
        self.assertEqual(self.kinds("Sorry, could you repeat that?")[0][-1][0], "repair_request")
        self.assertEqual(self.kinds("Just to confirm, thirty days, is that right?")[0][-1][:2], ("confirm", "q2"))
        self.assertEqual(self.kinds("Do you have any questions for me?", key=None)[0], [("qna_invite", None)])
        self.assertEqual(self.kinds("Thanks for your time, the team will be in touch.", key=None)[0][-1][0],
                         "closing")
        self.assertEqual(self.kinds("Would you prefer I call you back at a better time?")[0][-1][0], "busy_confirm")

    def test_text_beats_the_objective_and_the_mismatch_is_counted(self):
        kinds, signals = self.kinds("And what is your current yearly CTC?")
        self.assertEqual(kinds, [("ask", "q3")])
        intents, signals = val.classify(self.turn("And what is your current yearly CTC?",
                                                  snapshot_objective=PLAN[1][1]), {})
        self.assertEqual((intents[-1].kind, intents[-1].key), ("ask", "q3"))
        self.assertTrue(signals["text_objective_mismatch"])

    def test_objective_only_breaks_a_tie(self):
        intents, signals = val.classify(self.turn("And how soon could you join us?", snapshot_objective=PLAN[1][1]),
                                        {})
        self.assertEqual((intents[-1].kind, intents[-1].key, intents[-1].signal),
                         ("followup_or_ask", "q2", "objective_tiebreak"))

    def test_sayback_value_and_multi_question_order(self):
        intents, signals = val.classify(self.turn("You mentioned thirty days. What is your current yearly CTC?",
                                                  key="q3"), {}, delivered_by_key={"q2": ["Thirty days."]})
        self.assertEqual([i.kind for i in intents], ["sayback", "ask"])
        self.assertEqual(val.primary(intents).key, "q3")
        self.assertEqual(intents[0].value, "30")
        _, signals = self.kinds("What is your notice period? And your current yearly CTC?")
        self.assertTrue(signals["multi_question"])

    def test_fixed_copy_table_is_explicit_and_unmapped_constants_fail(self):
        stub = types.SimpleNamespace(PHONE_SILENCE_PROMPT_TEXT="Are you still there? No worries if you need a moment.",
                                     PHONE_ESSENTIAL_NOTICE_ASK="Could you say your notice period once more?",
                                     PHONE_REPEAT_PRESENCE_LEADS={"presence": "Yes, I can hear you."},
                                     PHONE_NEW_CANDIDATE_LINE_TEXT="Please tell me something new now.",
                                     PHONE_CHANNEL="phone")
        table = val.fixed_copy_table(stub)
        self.assertEqual(table["are you still there"], "presence")
        self.assertEqual(table["could you say your notice period once more"], "repair_request")
        self.assertEqual(table["yes i can hear you"], "statement")
        self.assertEqual(val.unmapped_fixed_copy(stub), ["PHONE_NEW_CANDIDATE_LINE_TEXT"])

    def test_botturn_has_no_arm_field(self):
        import dataclasses
        names = {f.name for f in dataclasses.fields(val.BotTurn)} | {f.name for f in dataclasses.fields(val.ServerView)}
        self.assertFalse(names & {"arm", "variant", "flags", "bundle", "logs", "env"})


class TestCard(unittest.TestCase):
    def setUp(self):
        self.call = basic_call()

    def verify(self, fact):
        card = {"facts": [fact], "answers": {}, "asked": []}
        out, report = persona.verify_card(card, self.call)
        return out["facts"], report

    def test_valid_card_passes_and_keys_come_from_the_slot_map(self):
        card = basic_card(self.call)
        self.assertEqual({f["slot"]: f["key"] for f in card["facts"]},
                         {"notice_period": "q2", "current_ctc": "q3", "expected_ctc": "q4",
                          "years_experience": "q1"})
        self.assertEqual(card["verification"]["trust"], "ok")

    def test_answer_points_must_cite_turns_of_their_own_question(self):
        t4 = turn_of(self.call, "expecting")
        card = {"answers": {"q1": {"points": [{"id": "A9", "evidence": [{"turn": t4, "quote": "expecting six lakhs"}]}]}}}
        out, report = persona.verify_card(card, self.call)
        self.assertEqual(out["answers"]["q1"]["points"], [])
        self.assertEqual(report["dropped"], [{"id": "A9", "rule": "T7"}])

    def test_slot_map_reads_the_question_not_a_stray_word(self):
        self.assertEqual(persona.slot_for_question(
            "How did your actual results compare to the targets you were expected to reach?"), "results_vs_target")
        self.assertEqual(persona.slot_for_question(
            "What is your expected annual CTC for this role, and how open are you to negotiating?"), "expected_ctc")
        self.assertEqual(persona.slot_for_question("What is your current yearly CTC?"), "current_ctc")

    def test_each_rule_drops_an_invented_bad_fact(self):
        t2, t3 = turn_of(self.call, "Thirty"), turn_of(self.call, "Four")
        bot_turn = t2 - 1
        cases = {
            "T3": {"id": "F", "slot": "notice_period", "value": "sixty days",
                   "evidence": [{"turn": t2, "quote": "Thirty days"}]},
            "T2": {"id": "F", "slot": "notice_period", "value": "thirty days",
                   "evidence": [{"turn": t2, "quote": "thirty days only"}]},
            "T6": {"id": "F", "slot": "notice_period", "value": "notice period",
                   "evidence": [{"turn": bot_turn, "quote": "notice period"}]},
            "T4": {"id": "F", "slot": "current_ctc", "value": "four lakhs at Acme",
                   "evidence": [{"turn": t3, "quote": "Four lakhs per annum"}]},
            "schema": {"id": "F", "slot": "favourite_colour", "value": "x", "evidence": [{"turn": t3, "quote": "Four"}]},
        }
        # T5: an unverified flag is REMOVED (the value it rode on is kept).
        facts, report = self.verify({"id": "F", "slot": "current_ctc", "value": "four lakhs",
                                     "flags": {"negotiable": True},
                                     "evidence": [{"turn": t3, "quote": "Four lakhs per annum"}]})
        self.assertEqual(facts[0]["flags"], {"negotiable": None})
        self.assertEqual(report["dropped"], [{"id": "F", "rule": "T5", "part": "flag:negotiable"}])
        for rule, fact in cases.items():
            facts, report = self.verify(fact)
            self.assertEqual(facts, [], rule)
            self.assertEqual(report["dropped"][0]["rule"], rule)
        _, report = self.verify(cases["T6"])
        self.assertEqual(report["trust"], "low")

    def test_short_quote_inside_a_longer_turn_is_kept(self):
        facts, _ = self.verify({"id": "F", "slot": "notice_period", "value": "thirty days",
                                "evidence": [{"turn": turn_of(self.call, "Thirty"), "quote": "thirty days"}]})
        self.assertEqual(len(facts), 1)

    def test_numbers_are_read_per_quote_not_on_joined_quotes(self):
        call = make_call([(PLAN[2][1], "It is about twenty", False), (None, "five lakhs total", False)])
        ids = [f.turn_id for f in call.facts]
        card = {"facts": [{"id": "F", "slot": "current_ctc", "value": "2500000",
                           "evidence": [{"turn": ids[0], "quote": "about twenty"},
                                        {"turn": ids[1], "quote": "five lakhs total"}]}]}
        out, report = persona.verify_card(card, call)
        self.assertEqual(out["facts"], [])
        self.assertEqual(report["dropped"][0]["rule"], "T3")

    def test_polarity_and_ctc_swap_rules(self):
        call = make_call([(PLAN[0][1], "I have never achieved my targets there.", False),
                          (PLAN[3][1], "My current is four lakh and I am expecting six lakh.", False)])
        a, b = (f.turn_id for f in call.facts)
        card = {"facts": [{"id": "F1", "slot": "results_vs_target", "value": "achieved my targets",
                           "evidence": [{"turn": a, "quote": "never achieved my targets"}]},
                          {"id": "F2", "slot": "current_ctc", "value": "six lakh",
                           "evidence": [{"turn": b, "quote": "My current is four lakh and I am expecting six lakh"}]},
                          {"id": "F3", "slot": "expected_ctc", "value": "six lakh",
                           "evidence": [{"turn": b, "quote": "My current is four lakh and I am expecting six lakh"}]}]}
        out, report = persona.verify_card(card, call)
        self.assertEqual([f["id"] for f in out["facts"]], ["F3"])
        self.assertEqual(sorted(d["rule"] for d in report["dropped"]), ["T4", "T8"])

    def test_ctc_ranges_and_cues_after_the_number_are_kept(self):
        call = make_call([(PLAN[3][1], "Maybe 11.5 to 12 LPA is what I'm expecting.", False),
                          (PLAN[2][1], "At the moment I'm getting 9.25 fixed.", False),
                          (PLAN[3][1], "Eleven to twelve.", False)])
        a, b, c = (f.turn_id for f in call.facts)
        card = {"facts": [
            {"id": "F1", "slot": "expected_ctc", "value": "11.5 to 12 LPA",
             "evidence": [{"turn": a, "quote": "Maybe 11.5 to 12 LPA is what I'm expecting"}]},
            {"id": "F2", "slot": "current_ctc", "value": "9.25 fixed",
             "evidence": [{"turn": b, "quote": "At the moment I'm getting 9.25 fixed"}]},
            {"id": "F3", "slot": "other", "value": "Eleven to twelve", "evidence": [{"turn": c, "quote": "Eleven to twelve"}]}]}
        out, report = persona.verify_card(card, call)
        self.assertEqual([f["id"] for f in out["facts"]], ["F1", "F2", "F3"], report)
        swapped = {"facts": [{"id": "F4", "slot": "current_ctc", "value": "11.5 to 12 LPA",
                              "evidence": [{"turn": a, "quote": "Maybe 11.5 to 12 LPA is what I'm expecting"}]}]}
        self.assertEqual(persona.verify_card(swapped, call)[1]["dropped"][0]["rule"], "T8")

    def test_history_must_be_earlier_than_the_value(self):
        call = make_call([(PLAN[1][1], "Sixty days.", False), (None, "Sorry, thirty days.", False)])
        a, b = (f.turn_id for f in call.facts)
        good = {"id": "F", "slot": "notice_period", "value": "thirty days",
                "evidence": [{"turn": b, "quote": "thirty days"}],
                "history": [{"value": "sixty days", "evidence": [{"turn": a, "quote": "Sixty days"}]}]}
        bad = dict(good, evidence=[{"turn": a, "quote": "Sixty days"}], value="sixty days",
                   history=[{"value": "thirty days", "evidence": [{"turn": b, "quote": "thirty days"}]}])
        self.assertEqual(len(persona.verify_card({"facts": [good]}, call)[0]["facts"]), 1)
        self.assertEqual(persona.verify_card({"facts": [bad]}, call)[1]["dropped"][0]["rule"], "T9")

    def test_a_bare_yes_carries_a_flag_only_after_a_bot_question_on_it(self):
        call = make_call([(PLAN[1][1] + " Could you join earlier if needed?", "Thirty days. Yes.", False),
                          (PLAN[2][1], "Yes.", False)])
        a, b = (f.turn_id for f in call.facts)
        ok = {"id": "F1", "slot": "notice_period", "value": "Thirty days", "flags": {"early_join": True},
              "evidence": [{"turn": a, "quote": "Thirty days. Yes."}]}
        bad = {"id": "F2", "slot": "current_ctc", "value": "Yes", "flags": {"negotiable": True},
               "evidence": [{"turn": b, "quote": "Yes"}]}
        out, report = persona.verify_card({"facts": [ok, bad]}, call)
        self.assertEqual([f["flags"] for f in out["facts"]], [{"early_join": True}, {"negotiable": None}])
        self.assertEqual(report["dropped"], [{"id": "F2", "rule": "T5", "part": "flag:negotiable"}])

    def test_untraceable_paraphrase_is_discarded_and_the_quote_kept(self):
        t = turn_of(self.call, "inside sales")
        card = {"answers": {"q1": {"points": [{"id": "A1", "text": "Led a huge enterprise team at Acme",
                                               "evidence": [{"turn": t, "quote": "inside sales for three years"}]}]}}}
        out, report = persona.verify_card(card, self.call)
        point = out["answers"]["q1"]["points"][0]
        self.assertNotIn("text", point)
        self.assertTrue(point["text_dropped"])
        self.assertEqual(report["facts_dropped"], 0)

    def test_style_counts_match_hand_counts(self):
        style = persona.measure_style(self.call)
        self.assertEqual(style["split_rate"]["num"], 1)
        self.assertEqual(style["barge_rate"]["num"], 0)
        self.assertEqual(style["questions_asked"], 1)


class TestGenerator(unittest.TestCase):
    def guard(self, value, quotes=None, bot="What is your notice period?"):
        return gen.guard(value, request_kind="ask", cited_quotes=quotes or {"F1": ["Thirty days"]}, bot_turn=bot,
                         target_words=8, recent=[])

    def test_guards(self):
        self.assertEqual(self.guard({"text": "It is thirty days.", "fact_ids": ["F1"], "kind": "answer"})[1], None)
        self.assertEqual(self.guard({"text": "It is sixty days.", "fact_ids": ["F1"], "kind": "answer"})[1], "G3")
        self.assertEqual(self.guard({"text": "Thirty days.", "fact_ids": [], "kind": "answer"})[1], "G3")
        self.assertEqual(self.guard({"text": "I worked at zentrix.", "fact_ids": [], "kind": "answer"})[1], "G8")
        self.assertEqual(self.guard({"text": "Thirty days?", "fact_ids": ["F1"], "kind": "answer"})[1], "G6")
        self.assertEqual(self.guard({"text": "x", "fact_ids": ["F9"], "kind": "answer"})[1], "G2")
        self.assertEqual(self.guard("not json")[1], "G1")
        long = {"text": " ".join(["really"] * 40), "fact_ids": [], "kind": "answer"}
        self.assertEqual(self.guard(long)[1], "G5")
        self.assertEqual(self.guard({"text": "Thank you for your time.", "fact_ids": [], "kind": "decline"})[1], "G7")
        # G10: a stance with no cited card fact (echoing the bot's question).
        self.assertEqual(self.guard({"text": "Yes, I'm open to negotiating.", "fact_ids": [], "kind": "answer"},
                                    bot="How open are you to negotiating?")[1], "G10")
        self.assertEqual(self.guard({"text": "I'm not sure about that.", "fact_ids": [], "kind": "decline"})[1], None)

    def test_publish_once_race_gives_one_text(self):
        with tempfile.TemporaryDirectory() as temp:
            cache = gen.PublishOnceCache(temp)
            results = []

            def writer(text):
                results.append(cache.publish("ab" * 32, {"value": text}))
            threads = [threading.Thread(target=writer, args=(f"t{i}",)) for i in range(6)]
            for t in threads:
                t.start()
            for t in threads:
                t.join()
            self.assertEqual(len({json.dumps(r) for r in results}), 1)
            self.assertEqual(cache.get("ab" * 32), results[0])

    def test_seeded_draws_are_stable_and_situational(self):
        a = gen.template("presence", gen.draw(17, "s", "presence", "presence:q2:1"))
        b = gen.template("presence", gen.draw(17, "s", "presence", "presence:q2:1"))
        self.assertEqual(a, b)


class _FakeBackend:
    """A model that returns fixed JSON (counts requests like the real one)."""

    def __init__(self, text, fact_ids=(), kind="answer"):
        self.requests = self.cache_hits = 0
        self.value = {"text": text, "fact_ids": list(fact_ids), "kind": kind}

    async def generate(self, payload, *, cited_quotes, target_words, recent):
        self.requests += 1
        text, failed = gen.guard(self.value, request_kind="ask", cited_quotes=cited_quotes,
                                 bot_turn=payload["BOT_TURN"], target_words=target_words, recent=recent)
        return {"text": text, "guard": failed, "fact_ids": self.value["fact_ids"] if text else [],
                "kind": self.value["kind"], "cache": False, "digest": "x"}

    async def same_expectation(self, **kw):
        self.requests += 1
        return {"verdict": False, "cache": False}


class TestResponsiveFlows(unittest.TestCase):
    def setUp(self):
        self.call = basic_call()
        self.card = basic_card(self.call)

    def test_unchanged_bot_replays_every_recorded_line(self):
        script, bot = run(converse(self.call, self.card))
        audit = audit_of(self.call, self.card, script, bot)
        self.assertEqual(audit["failure_codes"], [])
        self.assertEqual(audit["line_states"]["generated"], 1)  # the closing "No, that's all."
        self.assertEqual(audit["fidelity_inputs"]["F_source"], 1.0)
        self.assertEqual(audit["confidence"], "medium")
        self.assertEqual([r["provenance"] for r in script.lines][:6], ["historical_verbatim"] * 6)

    def test_early_answer_skip_is_not_needed_and_justified(self):
        call = make_call([
            (CONSENT, "Yes, sure.", True),
            (PLAN[0][1], "I sell online courses and my notice period is thirty days.", False),
            (PLAN[1][1], "Like I mentioned, thirty days.", False),
            (PLAN[2][1], "Four lakhs per annum.", False),
            (PLAN[3][1], "I am expecting six lakhs.", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        line = bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))
        bot.commit([line["text"]])
        bot.commit([line["text"]], covered=())  # S23: q2 stored from the intro words (copy)
        line = bot.hear(run(script.respond(bot.say("You mentioned your notice is thirty days. " + PLAN[2][1]),
                                             bot.server())))
        self.assertEqual(line["provenance"], "historical_verbatim")
        self.assertTrue(line["text"].startswith("Yes"))
        self.assertIn("Four lakhs", line["text"])
        reasons = [r["reason"] for r in script.accounted]
        self.assertTrue({"not_needed:answered_early", "not_needed:already_stored"} & set(reasons), reasons)

    def test_presence_and_repeat_are_answered_and_the_head_stays(self):
        script = resp.ResponsiveCandidateScript(self.call, card=self.card, seed=17)
        bot = FakeBot(self.call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        line = run(script.respond(bot.say("Are you still there?"), bot.server()))
        self.assertEqual(line["generated_kind"], "template")
        head = script.peek()
        line = run(script.respond(bot.say(PLAN[0][1]), bot.server()))
        self.assertEqual(line["source_turn_ids"], [head.turn_id])

    def test_new_followup_gets_a_card_answer_and_the_recorded_line_waits(self):
        script = resp.ResponsiveCandidateScript(self.call, card=self.card, seed=17)
        bot = FakeBot(self.call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.cursor = 1
        # The q2 answer first, then (back to back) what was left of passed q1:
        # the late facts END the turn, so a short one stays findable.
        line = bot.hear(run(script.respond(bot.say(PLAN[1][1]), bot.server())))
        self.assertIn("Thirty days", line["text"])
        self.assertTrue(script.has_pending())
        late = bot.hear(run(script.respond(bot.cont(), bot.server())))
        self.assertEqual(late["decision_reason"], "late_addition")
        self.assertFalse(script.has_pending())
        line = run(script.respond(bot.say("And roughly how soon could you join, if needed?",
                                          objective=PLAN[1][1]), bot.server()))
        self.assertEqual(line["line_state"], "generated")
        self.assertNotIn("not sure", line["text"].lower())

    def test_a_question_or_repeat_request_is_not_an_answer_so_a_reask_is_fair(self):
        call = make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell online courses.", False),
                          (PLAN[1][1], "Sorry, can you come again?", False), (None, "How many working days?", False),
                          (PLAN[1][1], "Thirty days.", False)])
        card = persona.deterministic_card(call)
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        first = bot.hear(run(script.respond(bot.say(PLAN[1][1]), bot.server())))
        self.assertEqual(first["text"], "Sorry, can you come again?")
        second = bot.hear(run(script.respond(bot.cont(), bot.server())))
        self.assertEqual(second["text"], "How many working days?")
        third = run(script.respond(bot.say(PLAN[1][1]), bot.server()))
        self.assertEqual(third["text"], "Thirty days.")
        self.assertEqual(script.counters["bot_reask_after_answer"], {})
        self.assertFalse(resp.is_answer_content("I'm sorry, can you come again?"))
        self.assertFalse(resp.is_answer_content("Alright, alright."))
        self.assertTrue(resp.is_answer_content("No no, 5.5 is the fixed part"))

    def test_callback_time_question_gets_a_time_answer_not_an_invented_date(self):
        script = resp.ResponsiveCandidateScript(self.call, card=self.card, seed=17)
        bot = FakeBot(self.call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        line = run(script.respond(bot.say("Alright. I can set up calls between nine and nine. "
                                          "What time on a later day would suit you?"), bot.server()))
        self.assertEqual(line["decision_reason"], "callback_time_vague")
        self.assertEqual(gen.guard({"text": line["text"], "fact_ids": [], "kind": "decline"}, request_kind="x",
                                   cited_quotes={}, bot_turn="", target_words=8, recent=[])[1], None)

    def test_a_planned_missing_part_followup_is_not_a_reask(self):
        script = resp.ResponsiveCandidateScript(self.call, card=self.card, seed=17)
        bot = FakeBot(self.call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.cursor = 1
        bot.hear(run(script.respond(bot.say(PLAN[1][1]), bot.server())))
        while script.has_pending():
            bot.hear(run(script.respond(bot.cont(), bot.server())))
        text = "And what is your notice period if an earlier joining were needed?"
        planned = val.BotTurn(heard=text, full=text, server_key="q2", keys=bot.keys, plan_text=bot.plan_text,
                              snapshot_fallback="Could you join earlier than that if needed?")
        line = run(script.respond(planned, bot.server()))
        self.assertEqual(script.counters["bot_reask_after_answer"], {})
        self.assertFalse(line["text"].startswith(("Like I said", "As I said")))
        forgotten = val.BotTurn(heard=PLAN[1][1], full=PLAN[1][1], server_key="q2", keys=bot.keys,
                                plan_text=bot.plan_text, snapshot_fallback=PLAN[1][1])
        run(script.respond(forgotten, bot.server()))
        self.assertEqual(script.counters["bot_reask_after_answer"], {"q2": 1})

    def test_consent_reask_gets_a_clearer_yes_not_the_same_word_again(self):
        call = make_call([(CONSENT, "Please.", True), (PLAN[0][1], "I sell courses.", False)])
        card = persona.deterministic_card(call)
        card["consent"] = {"value": "granted", "evidence": [{"turn": call.facts[0].turn_id, "quote": "Please"}]}
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17)
        bot = FakeBot(call)
        first = run(script.respond(bot.say(CONSENT)))
        again = run(script.respond(bot.say("Sorry, I didn't quite catch that. Is it okay if we carry on with "
                                           "this recorded call?")))
        self.assertEqual(first["text"], "Please.")
        self.assertNotEqual(again["text"], "Please.")
        self.assertEqual(again["decision_reason"], "consent_reask_card_granted")

    def test_identical_bot_sequences_give_identical_journals(self):
        a, _ = run(converse(self.call, self.card, "reask_new_words"))
        b, _ = run(converse(self.call, self.card, "reask_new_words"))
        self.assertEqual(json.dumps(a.journal, sort_keys=True), json.dumps(b.journal, sort_keys=True))
        self.assertEqual([r["text"] for r in a.lines], [r["text"] for r in b.lines])

    def test_model_line_is_guarded_and_journalled(self):
        call = make_call([(CONSENT, "Yes.", True), (PLAN[0][1], "I sell courses.", False),
                          (PLAN[2][1], "Four lakhs.", False)])
        card = persona.deterministic_card(call)
        backend = _FakeBackend("It is sixty days.")  # a number the card does not have
        script = resp.ResponsiveCandidateScript(call, card=card, seed=17, backend=backend)
        bot = FakeBot(call)
        bot.hear(run(script.respond(bot.say(CONSENT))))
        bot.started = True
        bot.commit([bot.hear(run(script.respond(bot.say(PLAN[0][1]), bot.server())))["text"]])
        line = run(script.respond(bot.say(PLAN[1][1]), bot.server()))
        self.assertEqual(line["decision_reason"], "ask_no_recorded_line:no_card_fact")
        self.assertEqual(script.counters["guard_rejections"], {"G3": 1})


class TestSeededBotDefects(unittest.TestCase):
    """Challenge M10: every seeded bot defect raises its named code."""

    def setUp(self):
        self.call = basic_call()
        self.card = basic_card(self.call)

    def codes(self, defect):
        script, bot = run(converse(self.call, self.card, defect))
        return audit_of(self.call, self.card, script, bot), script

    def test_clean_bot_has_no_codes(self):
        self.assertEqual(self.codes(None)[0]["failure_codes"], [])

    def test_reask_in_new_words(self):
        audit, script = self.codes("reask_new_words")
        self.assertIn("bot_reask_after_answer", audit["failure_codes"])
        self.assertTrue(any(r.get("text", "").startswith(("Like I said", "As I said")) for r in script.lines))

    def test_skipped_mandatory_question(self):
        audit, _ = self.codes("skip_q2")
        self.assertIn("passed_with_missing_fact", audit["failure_codes"])

    def test_sayback_of_a_value_never_said(self):
        audit, script = self.codes("sayback_unsaid")
        self.assertIn("bot_sayback_unsupported", audit["failure_codes"])
        self.assertTrue(any(r.get("decision_reason") == "sayback_correction" and "Thirty days" in r["text"]
                            for r in script.lines))

    def test_question_different_from_the_objective(self):
        self.assertIn("bot_text_objective_mismatch", self.codes("objective_mismatch")[0]["failure_codes"])

    def test_cut_question_is_never_answered(self):
        audit, script = self.codes("cut_question")
        self.assertEqual(audit["unheard_question_answered"], 0)
        self.assertEqual(script.counters["unheard_repairs"], 1)

    def test_presence_check_right_after_an_answer(self):
        self.assertIn("presence_after_content", self.codes("presence_after_answer")[0]["failure_codes"])

    def test_bot_loop_until_the_cap_is_the_bots_failure(self):
        audit, script = self.codes("loop")
        self.assertIn("caller_exhausted_by_bot_loop", audit["failure_codes"])
        self.assertNotEqual(audit["confidence"], "invalid")

    def test_correction_filed_on_the_current_key(self):
        audit, script = self.codes("wrong_sayback_filed_here")
        self.assertTrue(any(r.get("decision_reason") == "sayback_correction" for r in script.lines))
        self.assertIn("generated_wrong_owner", audit["failure_codes"])

    def test_first_answer_dropped_then_reasked(self):
        self.assertIn("answer_needed_redelivery", self.codes("drop_first")[0]["failure_codes"])

    def test_truly_lost_recorded_answer_still_fails_unchanged_audit(self):
        from tools.m036_simulator_audit import audit_call
        script, bot = run(converse(self.call, self.card))
        bot.boundaries[1]["turns"] = []  # the notice answer vanished from its boundary
        bot.items = [i for i in bot.items if "Thirty" not in i["text"]]
        audit = audit_call(self.call, trace=bot.trace, ledger=bot.ledger(), script_accounted=script.accounted,
                           lines=script.lines, tts_requests=[], segments=[], goodbye_shape=lambda t: False)
        self.assertTrue(audit["lost_turn_ids"] or audit["not_persisted_turn_ids"])


class TestArmBlind(unittest.TestCase):
    def test_decision_modules_never_read_arm_flags_logs_or_env(self):
        banned = {"variant", "arm", "LogTap", "production_log_counts", "environ", "getenv"}
        for name in ("m036_caller_validity", "m036_caller_responsive", "m036_caller_generate", "m036_caller_audit",
                     "m036_caller_persona"):
            tree = ast.parse((VOICE / "tools" / f"{name}.py").read_text(encoding="utf-8"))
            used = {n.id for n in ast.walk(tree) if isinstance(n, ast.Name)} | {
                n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)} | {
                a.arg for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) for a in n.args.args}
            self.assertFalse(used & banned, (name, used & banned))
            text = (VOICE / "tools" / f"{name}.py").read_text(encoding="utf-8")
            self.assertNotIn("PHONE_M036", text, name)


if __name__ == "__main__":
    unittest.main()
