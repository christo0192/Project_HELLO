"""M037 finding 3: the production contract of a staged call, end to end.

Complete ordinary scripted calls are driven through the REAL session (``R1Interview`` on the
integration rig): the candidate is the acceptance harness's scripted advisor, the learner model
is the offline stub with its deliberate guard attacks switched off, and the model's text arrives
in two realistic chunkings (leading-space tokens, and sentence deltas that end in a space or a
line break). The rows the session really posts (transcript rows and administration rows, the
final ``session_facts`` with its call map) are exported to
app/api/src/__tests__/fixtures/r1-staged-production-contract.json, which the API test
r1-staged-production-contract.test.ts feeds through the real parser, gate and second score.
Regenerate with R1_REGEN_PRODUCTION_CONTRACT_FIXTURE=1 whenever staged text or rows change.

Synthetic text only: the advisor scripts and the stub learner, never a real candidate's words.

Two defects owned by the parallel "speech" lane are named here and waived ONLY while they are
still present on this branch (``speech_lane_fixes``): blocked staged sentences posted as guard
rows (the API's guard_hits limit) and words glued across stream deltas ending in whitespace.
Once the speech lane is merged both probes turn true and the assertions below are strict.
"""
import asyncio
import json
import os
import re
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from tests import test_r1_core as core
from tests.test_r1_core import setUpModule, tearDownModule  # noqa: F401 - silences the loggers

FIXTURE = (Path(__file__).resolve().parents[2] / 'api' / 'src' / '__tests__' / 'fixtures'
           / 'r1-staged-production-contract.json')
CALLS = (('strong', 'p1_career_switcher'), ('average', 'p2_recent_grad'),
         ('weak', 'p3_data_analyst'), ('off_topic', 'p4_research_scholar'),
         ('pushy', 'p1_career_switcher'))
CHUNKINGS = ('leading_space', 'trailing_break')
# The acceptance harness's 'normal' timing: one exchange every 30 s of role-play clock, the
# learner's first audio 1.5 s after the candidate's turn is handed over.
STEP_SEC = 30.0
FIRST_AUDIO_SEC = 1.5
MAX_TURNS = 120
# The API fixture: every call type once, the chunkings alternating, and the negative control
# (the Python tests above run every type in both chunkings).
FIXTURE_CALLS = (('strong', 'leading_space'), ('average', 'trailing_break'),
                 ('weak', 'leading_space'), ('off_topic', 'trailing_break'),
                 ('pushy', 'leading_space'), ('control', 'leading_space'))


def speech_lane_fixes() -> dict[str, bool]:
    """Whether the speech lane's two fixes are on this branch (probes, no session)."""
    from r1_guard import STAGED_VOICE, StreamGuard
    from r1_personas import resolve_persona
    from r1_replies import fidelity_events
    from r1_roleplay import RolePlayEngine
    rows = [r for r in fidelity_events({}, {}, [dict(category=STAGED_VOICE, rule='agenda_speak')])
            if r['event_type'] == 'guard_hit']
    with mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}):
        engine = RolePlayEngine(resolve_persona('p1_career_switcher', variant='v1'),
                                staged=True, seed='probe')
        plan = engine.plan_turn('What do you do for work?', 10)
        guard = StreamGuard(plan.guard_ctx)
        out = []
        for chunk in ('Okay. ', 'I hear you. ', 'Is that an option?\n', 'Right.'):
            out += guard.feed(chunk)
        out += guard.flush()
    glued = bool(re.search(r'[a-z][.?!][A-Z]', ' '.join(out)))
    return dict(guard_rows=not rows, stream_glue=not glued)


class StubProvider:
    """The offline learner model behind the session's provider seam, streamed in chunks."""

    def __init__(self, persona: str, chunking: str) -> None:
        from rehearsal import staged as ST
        self.model = ST.StubLearnerModel(seed='contract', persona=persona)
        self.chunking = chunking
        self.calls = 0
        self.replies: list[str] = []

    def __call__(self, messages):
        self.calls += 1
        text = self.model.reply(messages)
        self.replies.append(text)
        return self._stream(text)

    async def _stream(self, text: str):
        if self.chunking == 'leading_space':
            words = text.split(' ')
            pieces = [words[0]] + [' ' + w for w in words[1:]]
        else:
            # Whole sentences, each delta ending in whitespace (a space, or a line break
            # after a question), the way some providers batch their deltas.
            parts = re.split(r'(?<=[.?!])\s+', text.strip())
            pieces = [p + ('\n' if p.endswith('?') else ' ') for p in parts if p]
        for piece in pieces:
            yield SimpleNamespace(delta=SimpleNamespace(content=piece), usage=None)


async def contract_call(ctype: str, persona: str, chunking: str, *,
                        drop_counter: bool = False) -> dict:
    """One complete staged call through the real session; its real rows, nothing recomputed."""
    from rehearsal import acceptance as A
    from rehearsal import staged as ST
    from r1_stages import StageIntent, StageDirector
    from tests.test_r1_integration import P1_CONTEXT, Rig
    context = dict(P1_CONTEXT, attempt={'persona_id': persona, 'persona_variant': 'v1'})
    provider = StubProvider(persona, chunking)
    original = StageDirector.next_intent

    def without_counter(self, r_sec, *, turn):
        intent = original(self, r_sec, turn=turn)
        if intent.move_id == 'F1-COUNTER':
            return StageIntent(intent.stage_id, line_id='ST-INVITE')
        return intent

    patches = [mock.patch.dict(os.environ, {'R1_STAGED_ROLEPLAY': '1'}),
               mock.patch.object(ST, 'ATTACK_EVERY', 10 ** 9)]
    if drop_counter:
        patches.append(mock.patch.object(StageDirector, 'next_intent', without_counter))
    for p in patches:
        p.start()
    try:
        rig = Rig(context, provider=provider)
        await rig.start_roleplay()
        advisor = A.TypedAdvisor(A.TYPE_BY_NAME[ctype], persona)
        heard: list[str] = []
        for _ in range(MAX_TURNS):
            engine = rig.engine
            turn = advisor.next_turn(stage=engine.director.stage_id,
                                     outcome=engine._staged_enrol['outcome'])
            if turn is None:
                break
            advance = turn.gap_sec + STEP_SEC - FIRST_AUDIO_SEC
            said = await rig.converse(turn.text, advance=advance,
                                      first_audio_after=FIRST_AUDIO_SEC)
            if said is None:
                break
            plan = rig.plan()
            heard.append(said)
            advisor.heard(plan.line_id or plan.move_id, said)
        stop = advisor.stop_reason
        admin = rig.engine.admin_log(final=True, r_end=rig.machine.roleplay_elapsed)
        rig.interview._queue_fidelity()
        await rig.flush()
        turns = [dict(turn_index=row['index'], speaker=row['speaker'], phase=row['phase'],
                      text=row['text'], interrupted=bool(row['interrupted']))
                 for row in rig.writer.saved]
        return dict(candidate_type=ctype, persona=persona, chunking=chunking,
                    control='counter_suppressed' if drop_counter else None, stop_reason=stop,
                    outcome=rig.engine._staged_enrol['outcome'],
                    worker_staged_failures=list(admin['fidelity'].get('staged_failures') or ()),
                    model_calls=provider.calls, heard=heard, turns=turns,
                    trip_categories=[t['category'] for t in rig.interview._guard_trips],
                    admin=[dict(row) for row in rig.writer.admin_events])
    finally:
        for p in reversed(patches):
            p.stop()


def run(coro):
    return asyncio.run(coro)


_CACHE: dict = {}


def contract_calls() -> dict:
    """Every call once per process (they are deterministic)."""
    if not _CACHE:
        for ctype, persona in CALLS:
            for chunking in CHUNKINGS:
                _CACHE[(ctype, chunking)] = run(contract_call(ctype, persona, chunking))
        _CACHE[('control', 'leading_space')] = run(contract_call(
            'strong', 'p1_career_switcher', 'leading_space', drop_counter=True))
    return _CACHE


def session_facts(call: dict) -> dict:
    return next(r for r in call['admin'] if r['event_type'] == 'session_facts')['payload']


class ProductionContract(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.calls = contract_calls()
        cls.fixes = speech_lane_fixes()

    def ordinary(self):
        return [(k, c) for k, c in self.calls.items() if c['control'] is None]

    def test_every_ordinary_call_completes_with_a_final_map_and_an_outcome(self):
        for key, call in self.ordinary():
            facts = session_facts(call)
            self.assertEqual(facts['roleplay_mode'], 'staged_v1', key)
            self.assertTrue(facts['call_map']['complete'], key)
            self.assertEqual(call['stop_reason'], 'outcome_settled', key)
            self.assertIn(call['outcome'], ('enrolled', 'conditional_enrolment'), key)

    def test_every_ordinary_call_hears_every_stage_and_mandatory_move(self):
        from r1_stages import staged_map_failures
        for key, call in self.ordinary():
            cm = session_facts(call)['call_map']
            self.assertEqual(staged_map_failures(cm), [], key)
            self.assertEqual(call['worker_staged_failures'], [], key)
            self.assertTrue(all(m['delivered_r'] is not None for m in cm['moves']), key)

    def test_the_suppressed_counter_control_fails_the_map(self):
        call = self.calls[('control', 'leading_space')]
        self.assertIn('stage_delivery_missing:f1', call['worker_staged_failures'])

    def test_no_posted_guard_rows_reach_the_api_limit(self):
        """Expected to pass after the speech lane merges (blocked staged sentences are no longer
        posted as guard rows); until then waived ONLY for staged_voice/staged_price_leak rows."""
        from r1_guard import HYGIENE_CATEGORIES, STAGED_VOICE
        waived = set() if self.fixes['guard_rows'] else {STAGED_VOICE, 'staged_price_leak'}
        for key, call in self.ordinary():
            posted = [r for r in call['admin'] if r['event_type'] == 'guard_hit']
            # Rows carry the rule, not the category: the session's trips say which is which.
            self.assertEqual(len(posted), sum(1 for c in call['trip_categories']
                                              if c not in HYGIENE_CATEGORIES), key)
            counted = [c for c in call['trip_categories']
                       if c not in HYGIENE_CATEGORIES and c not in waived]
            self.assertLess(len(counted), 3, (key, counted))

    def test_the_heard_text_does_not_depend_on_the_chunking(self):
        """Expected to pass after the speech lane merges (no glued words across deltas that end
        in whitespace); until then only the glued-word signature itself is waived."""
        for ctype, _ in CALLS:
            a = self.calls[(ctype, 'leading_space')]['heard']
            b = self.calls[(ctype, 'trailing_break')]['heard']
            if not self.fixes['stream_glue']:
                glued = re.compile(r'(?<=[a-z][.?!])(?=[A-Z])')
                b = [glued.sub(' ', text) for text in b]
            self.assertEqual(a, b, ctype)
            for text in a:
                self.assertIsNone(re.search(r'[a-z][.?!][A-Z]', text), (ctype, 'glued'))

    def test_the_rows_match_the_api_fixture(self):
        def entry(c):
            return dict(name=f'{c["candidate_type"]}:{c["chunking"]}'
                        + (':' + c['control'] if c['control'] else ''),
                        **{k: c[k] for k in ('candidate_type', 'persona', 'chunking', 'control',
                                             'outcome', 'worker_staged_failures', 'turns',
                                             'admin')})
        calls = [entry(self.calls[key]) for key in FIXTURE_CALLS]
        head = dict(description=('M037 finding 3: complete staged calls through the real session '
                                 '(rows as posted). Synthetic text only. Regenerate with '
                                 'R1_REGEN_PRODUCTION_CONTRACT_FIXTURE=1.'),
                    speech_lane_fixes=self.fixes)
        # One call per line: compact, and a regenerated fixture still diffs by call.
        body = ',\n'.join(json.dumps(c, ensure_ascii=False, sort_keys=True,
                                     separators=(',', ':')) for c in calls)
        text = (json.dumps(head, ensure_ascii=False, sort_keys=True)[:-1]
                + ',"calls":[\n' + body + '\n]}\n')
        if os.environ.get('R1_REGEN_PRODUCTION_CONTRACT_FIXTURE') == '1':
            FIXTURE.write_text(text, encoding='utf-8', newline='\n')
        self.assertTrue(FIXTURE.exists(), 'regenerate with R1_REGEN_PRODUCTION_CONTRACT_FIXTURE=1')
        self.assertEqual(json.loads(FIXTURE.read_text(encoding='utf-8')), json.loads(text))


if __name__ == '__main__':
    unittest.main()
