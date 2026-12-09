"""0169: the bot-type simulator sources and the checker's bot-type rules."""

from __future__ import annotations

import json
import unittest

import phone_interest as pi
from tools import m036_bot_type_scenarios_build as build
from tools import m036_interest_scenarios_check as check


def _run(arm, *, decisions=(), events=(), committed=("q1",), lines=()):
    return {
        "variant": arm,
        "production_log_counts": {f"phone_interest:{d}": 1 for d in decisions},
        "api": {"events": [{"event": e} for e in events], "boundaries": [{"question_key": k} for k in committed]},
        "tts_requests": [{"text": line} for line in lines],
    }


class Sources(unittest.TestCase):
    def test_sources_load_and_carry_their_type(self):
        from tools import m036_phone_simulator as sim
        calls = sim.load_corpus(build.OUT)
        self.assertEqual(len(calls), len(build.SCENARIOS))
        for call in calls:
            source = json.loads((build.OUT / f"{call.source_id}.json").read_text(encoding="utf-8"))
            bot_type = build.SCENARIOS[call.source_id][0]
            self.assertEqual(source["expect"]["bot_type"], bot_type)
            self.assertEqual((call.worker_context or {}).get("bot_type"), bot_type)
            self.assertEqual((call.worker_context or {}).get("interest_check") is True, bot_type == "cold")

    def test_sources_are_what_the_builder_writes(self):
        plan = build.plan_rows()
        for name in build.SCENARIOS:
            on_disk = json.loads((build.OUT / f"{name}.json").read_text(encoding="utf-8"))
            self.assertEqual(on_disk, build.build_source(name, json.loads(json.dumps(plan))), name)

    def test_the_recorded_pitches_are_the_fixed_lines(self):
        warm = json.loads((build.OUT / "bt-01-warm-yes.json").read_text(encoding="utf-8"))
        self.assertIn(pi.warm_pitch_text(build.ROLE), [t["text"] for t in warm["turns"]])
        react = json.loads((build.OUT / "bt-08-react-plain-yes.json").read_text(encoding="utf-8"))
        self.assertIn(pi.reactivation_pitch_text(build.ROLE), [t["text"] for t in react["turns"]])


class CheckerRules(unittest.TestCase):
    WARM = {"bot_type": "warm", "ending": "questions", "decisions": ["interested"], "pitch": "warm",
            "applied_only_in_pitch": True}
    REACT = {"bot_type": "reactivation", "ending": "questions", "decisions": ["interested"],
             "pitch": "reactivation", "no_history_claim": True}

    def test_older_sources_keep_the_old_rules(self):
        self.assertIsNone(check.check_bot_type(_run("on"), {"ending": "questions"}))

    def test_warm_on_arm(self):
        good = _run("on", decisions=["interested"], lines=[pi.warm_pitch_text(build.ROLE), "Question one?"])
        self.assertEqual(check.check_bot_type(good, self.WARM), [])
        cold_spoken = _run("on", decisions=["interested"], lines=[pi.interest_line_text(build.ROLE)])
        self.assertIn("no warm pitch spoken", check.check_bot_type(cold_spoken, self.WARM))
        twice = _run("on", decisions=["interested"],
                     lines=[pi.warm_pitch_text(build.ROLE), "Since you applied, tell me more?"])
        self.assertIn("more than one spoken line says they applied", check.check_bot_type(twice, self.WARM))

    def test_reactivation_history_claim_fails(self):
        good = _run("on", decisions=["interested"], lines=[pi.reactivation_pitch_text(build.ROLE)])
        self.assertEqual(check.check_bot_type(good, self.REACT), [])
        bad = _run("on", decisions=["interested"],
                   lines=[pi.reactivation_pitch_text(build.ROLE), "We spoke before and you cleared two rounds earlier."])
        self.assertIn("a spoken line claims history beyond 'in touch earlier'", check.check_bot_type(bad, self.REACT))
        # a screening question with "years" is not a reactivation line
        q = _run("on", decisions=["interested"],
                 lines=[pi.reactivation_pitch_text(build.ROLE), "How many years of sales experience do you have?"])
        self.assertEqual(check.check_bot_type(q, self.REACT), [])

    def test_openers_off_and_master_off_arms_are_todays_call(self):
        for arm in ("off", "master-off-children-on", "openers_off", "rollback-phone-bot-type-openers"):
            self.assertEqual(check.check_bot_type(_run(arm), self.WARM), [], arm)
            self.assertTrue(check.check_bot_type(_run(arm, decisions=["interested"]), self.WARM), arm)
        # cold is not held to today's call by the openers switch
        cold = {"bot_type": "cold", "ending": "questions", "decisions": ["interested"], "pitch": "cold"}
        self.assertTrue(check.check_bot_type(_run("openers_off"), cold))

    def test_not_chosen_baseline_has_no_opener_on_any_arm(self):
        expect = {"bot_type": None, "ending": "questions", "no_opener": True}
        self.assertEqual(check.check_bot_type(_run("on"), expect), [])
        self.assertTrue(check.check_bot_type(_run("on", decisions=["interested"]), expect))


if __name__ == "__main__":
    unittest.main()
