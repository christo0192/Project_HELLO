"""M036 responsive caller on the audio rig: pure parts (bare Python).

Rig cards from scenario lines, the scenario-as-call shape, and the hearing
gate (TTS-node text kept only in the share of audio that really played).
"""
from __future__ import annotations

import unittest

from tools import m036_caller_rig as rig
from tools import m036_live_scenarios as scenarios

RATE = 16000


def pcm(seconds):
    return b"\x00\x00" * int(RATE * seconds)


class TestRigCards(unittest.TestCase):
    def test_every_invented_scenario_gets_a_trusted_card_from_its_own_lines(self):
        bank = scenarios.load("invented")
        self.assertGreaterEqual(len(bank), 30)
        for scenario in bank:
            card = rig.invented_card(scenario)
            self.assertEqual(card["verification"]["trust"], "ok", scenario.name)
            self.assertEqual(card["verification"]["facts_dropped"], 0, scenario.name)
            texts = " ".join(line.text for line in scenario.lines)
            for fact in card["facts"]:
                for ev in fact["evidence"]:
                    self.assertIn(ev["quote"], texts)

    def test_style_overrides_by_behaviour_name(self):
        bank = {s.name: s for s in scenarios.load("invented")}
        self.assertEqual(rig.invented_card(bank["one_word"])["style"]["verbosity"], "terse")
        self.assertEqual(rig.invented_card(bank["interrupt_every_line"])["style"]["barge_rate"]["rate"], 1.0)

    def test_terminal_lines_become_callback_and_withdrawal_evidence(self):
        bank = {s.name: s for s in scenarios.load("invented")}
        self.assertTrue(rig.invented_card(bank["callback_midcall"])["callback"]["asked"])
        self.assertTrue(rig.invented_card(bank["opt_out"])["withdrawal"]["withdrew"])

    def test_rig_call_keeps_the_oracle_turn_ids_and_marks_barges(self):
        bank = {s.name: s for s in scenarios.load("invented")}
        scenario = bank["interrupt_every_line"]
        call = rig.rig_call(scenario)
        self.assertEqual([f.turn_id for f in call.facts], [f.turn_id for f in scenario.source_call().facts])
        self.assertTrue(all(f.interrupted for f in call.facts))
        bots = [r for r in call.historical_turns if r["speaker"] == "bot"]
        self.assertEqual([b["text"] for b in bots], [q["text"] for q in scenario.questions])


class TestRigHearing(unittest.TestCase):
    def test_played_speech_is_heard_in_full(self):
        hearing = rig.RigHearing()
        speech = hearing.start(1.0)
        hearing.add_text(speech, "What is your notice period?")
        hearing.add_audio(speech, 2.0, 1.2)
        view = hearing.heard_since(0.5, [{"start": 1.25, "pcm": pcm(2.0)}], rate=RATE)
        self.assertEqual(view, {"heard": "What is your notice period?", "full": "What is your notice period?",
                                "lost": False})

    def test_cut_speech_keeps_only_the_played_share(self):
        hearing = rig.RigHearing()
        speech = hearing.start(1.0)
        hearing.add_text(speech, "Thanks. And what is your notice period?")
        hearing.add_audio(speech, 4.0, 1.2)
        view = hearing.heard_since(0.5, [{"start": 1.25, "pcm": pcm(1.0)}], rate=RATE)
        self.assertTrue(view["lost"])
        self.assertEqual(view["heard"], "Thanks.")

    def test_speech_that_never_played_is_unheard(self):
        hearing = rig.RigHearing()
        speech = hearing.start(1.0)
        hearing.add_text(speech, "What is your notice period?")
        view = hearing.heard_since(0.5, [], rate=RATE)
        self.assertEqual((view["heard"], view["lost"]), ("", True))
        self.assertEqual(view["full"], "What is your notice period?")

    def test_only_speech_since_the_mark_counts(self):
        hearing = rig.RigHearing()
        old = hearing.start(0.1)
        hearing.add_text(old, "Old line.")
        hearing.add_audio(old, 1.0, 0.2)
        new = hearing.start(3.0)
        hearing.add_text(new, "New line?")
        hearing.add_audio(new, 1.0, 3.1)
        view = hearing.heard_since(2.0, [{"start": 0.2, "pcm": pcm(1.0)}, {"start": 3.1, "pcm": pcm(1.0)}], rate=RATE)
        self.assertEqual(view["heard"], "New line?")


if __name__ == "__main__":
    unittest.main()
