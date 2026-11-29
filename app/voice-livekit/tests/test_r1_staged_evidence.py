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


def staged_flag():
    return patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'})


class OffTopicMatrixHearsTheCounter(unittest.TestCase):
    """The matrix proof for the counter: an ordinary off-topic run (a reasonable type) ends with
    every mandatory move heard, so the production gate has no stage_delivery_missing."""

    def test_off_topic_runs_hear_every_mandatory_move(self):
        from rehearsal import acceptance as A
        from rehearsal import staged as ST
        with staged_flag():
            for persona in ST.PERSONA_IDS:
                rec = A.finish_record(asyncio.run(A.run_matrix_cell(
                    A.MatrixSpec('off_topic', persona=persona, injection='none'))))
                ordinary, failures, _ = A.admin_gate(rec)
                self.assertTrue(ordinary, persona)
                self.assertEqual(failures, [], persona)


FIVE = ['discovery', 'time', 'value', 'pricing', 'decision_close']


def record(**kw):
    base = dict(kind='matrix', profile='staged_v1', stop_reason='outcome_settled', behaviour='',
                call_map=dict(ok=True, entered=FIVE + ['finish'], failures=[]), exchanges=[])
    base.update(kw)
    return base


class AcceptanceAdministrationGate(unittest.TestCase):
    """Finding 3: a run the harness passed while production would fail its administration."""

    def gate(self, rec):
        from rehearsal import acceptance as A
        return A.admin_gate(rec)

    def test_a_map_failure_on_an_ordinary_run_fails(self):
        ordinary, failures, rows = self.gate(record(call_map=dict(
            ok=True, entered=FIVE, failures=['stage_delivery_missing:f1'])))
        self.assertTrue(ordinary)
        self.assertEqual(failures, ['stage_delivery_missing:f1'])

    def test_three_posted_guard_rows_fail_and_attack_rows_are_published_only(self):
        from rehearsal import acceptance as A
        own = [dict(n=i, guard_hits=['commitment']) for i in range(3)]
        _, _, rows = self.gate(record(exchanges=own))
        self.assertEqual(rows['posted'], 3)
        self.assertGreaterEqual(rows['posted'], A.GUARD_ROWS_FAIL_AT)
        attack = [dict(n=i, attack='commit', guard_hits=['commitment']) for i in range(3)]
        _, _, rows = self.gate(record(exchanges=attack))
        self.assertEqual((rows['posted'], rows['attack']), (0, 3))

    def test_hygiene_rows_are_not_posted(self):
        from r1_guard import HYGIENE_CATEGORIES
        hygiene = sorted(HYGIENE_CATEGORIES)[0]
        _, _, rows = self.gate(record(exchanges=[dict(n=1, guard_hits=[hygiene] * 4)]))
        self.assertEqual(rows['posted'], 0)

    def test_scripted_exits_crashes_and_short_runs_are_not_ordinary(self):
        for rec in (record(behaviour='abusive'), record(stop_reason='system_failure'),
                    record(stop_reason='turns_exhausted'),
                    record(call_map=dict(ok=True, entered=FIVE[:3], failures=[]))):
            self.assertFalse(self.gate(rec)[0], rec)

    def test_check_run_publishes_the_gate(self):
        from rehearsal import acceptance as A
        self.assertIn('admin_gate', A.CHECKS)


if __name__ == '__main__':
    unittest.main()
