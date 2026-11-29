"""M037 evidence lane: the pricing counter, the acceptance administration check, the score
readers, the call-map summary and the delivery clocks. Synthetic text only."""
import asyncio
import os
import unittest
from unittest.mock import patch


def director(**kwargs):
    from r1_stages import StageDirector
    return StageDirector(**kwargs)


def to_pricing(d):
    """Walk a director to the pricing stage with every earlier move heard."""
    turn = 0
    for move, r in (('F2-PRIMARY', 400), ('F2-PUSH', 420), ('F3-PRIMARY', 640), ('F3-PUSH', 660)):
        turn += 1
        d.observe_candidate('Tell me more.', r, turn=turn)
        d.record_spoken(move, r + 1, turn=turn)
    turn += 1
    d.observe_candidate('Here is how it works.', 900, turn=turn)
    assert d.stage_id == 'pricing', d.stage_id
    return turn


class PricingCounterIsNeverSkipped(unittest.TestCase):
    """An off-topic candidate used to spend the pricing depth budget on hints and chat, so the
    stage left with ST-UNRESOLVED before the mandatory F1 counter was ever said."""

    def test_depth_budget_never_exits_before_the_owed_counter(self):
        d = director()
        turn = to_pricing(d)
        turn += 1
        self.assertEqual(d.next_intent(905, turn=turn).move_id, 'F1-ANCHOR')
        d.record_spoken('F1-ANCHOR', 906, turn=turn)
        for _ in range(8):  # substantive chat spends the depth budget (F1 maximum 7)
            turn += 1
            d.observe_candidate('By the way, did you watch the match?', 910 + turn, turn=turn)
            d.record_spoken('ST-HINT-funding-1', 911 + turn, turn=turn)
        self.assertTrue(d.depth_exhausted)
        turn += 1
        d.observe_candidate('Which city are you in?', 960, turn=turn)
        intent = d.next_intent(960, turn=turn)
        self.assertEqual(intent.move_id, 'F1-COUNTER')
        d.record_spoken('F1-COUNTER', 962, turn=turn)
        self.assertEqual(d.stage_id, 'pricing')
        # She hears the counter and the candidate gets a turn to answer it; then the spent
        # deep path closes the stage truthfully as unresolved.
        turn += 1
        d.observe_candidate('We can look at a lower monthly amount.', 990, turn=turn)
        self.assertTrue(d.response_after('F1-COUNTER'))
        self.assertEqual(d.next_intent(990, turn=turn).line_id, 'ST-UNRESOLVED')

    def test_the_same_holds_for_every_objection_stage_test(self):
        d = director()
        d.observe_candidate('Tell me more.', 400, turn=1)
        d.record_spoken('F2-PRIMARY', 401, turn=1)
        for turn in range(2, 11):
            d.observe_candidate('Did you see the news today?', 401 + turn, turn=turn)
            d.record_spoken('ST-HINT-time-1', 402 + turn, turn=turn)
        self.assertTrue(d.depth_exhausted)
        self.assertEqual(d.next_intent(420, turn=11).move_id, 'F2-PUSH')


if __name__ == '__main__':
    unittest.main()
