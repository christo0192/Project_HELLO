"""S11 acceptance tooling: replay driver, scenario matrix, pass-bar checker, balance guard.

Owner (M037 roadmap, S11, AUTHORITATIVE, verbatim): "i want you to take this testing part very
very seriously and i donot want any bugs or any malfunctions or conversational flow misses to be
seen." Cost: "you can use the deepseek balance. i will top up once it goes below 1$".

Offline only: no model, key, network, database or deployment. Every transcript here is INVENTED;
no real transcript, candidate name, link token or key may ever be added to this file.
"""
import asyncio
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from rehearsal import acceptance as A
from rehearsal import staged as ST

INVENTED_LINES = (
    "Hello, thanks for taking the call. Is now a good time?",
    "What do you do for work at the moment?",
    "Why are you looking at data science now?",
    "How many hours a week could you give to learning?",
    "Who else would be part of this decision?",
    "Our programme has live weekend classes and a mentor for each learner.",
    "Most learners with full-time jobs manage it with about eight hours a week.",
    "The fee is in the deck, and we also have EMI options.",
    "The projects match the analytics work you already do.",
    "What monthly amount would feel comfortable for you?",
    "We can split the fee across twelve months.",
    "Shall I send you the enrolment link so you can join the next batch?",
    "Great, I'll send it over now.",
)
FAKE_KEY = 'sk-' + 'x' * 30


def invented_transcript(timed=True):
    rows, r = [], 5.0
    for line in INVENTED_LINES:
        row = {'role': 'candidate', 'text': line, 'phase': 'roleplay'}
        if timed:
            row['r_sec'] = r
        rows.append(row)
        rows.append({'role': 'bot', 'text': 'an invented learner reply', 'phase': 'roleplay'})
        r += 75.0
    return {'persona': 'p2_recent_grad', 'variant': 'v2', 'turns': rows}


def run(coro):
    return asyncio.run(coro)


class TempDir(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self._tmp.name)
        self._env = mock.patch.dict(os.environ, {}, clear=False)
        self._env.start()
        os.environ.pop('DEEPSEEK_API_KEY', None)

    def tearDown(self):
        self._env.stop()
        self._tmp.cleanup()

    def write_transcript(self, data, name='invented.json'):
        path = self.dir / name
        path.write_text(json.dumps(data), encoding='utf-8')
        return path


class Transcripts(TempDir):
    def test_groups_candidate_rows_skips_other_phases_and_reads_timings(self):
        data = {'persona': 'p3_data_analyst', 'turns': [
            {'role': 'bot', 'text': 'interviewer intro', 'phase': 'intro'},
            {'role': 'candidate', 'text': 'intro answer', 'phase': 'intro'},
            {'speaker': 'advisor', 'text': 'First part.', 'r_sec': 12, 'phase': 'roleplay'},
            {'speaker': 'advisor', 'text': 'Second part.', 'r_sec': 15, 'phase': 'roleplay'},
            {'role': 'bot', 'text': 'reply', 'phase': 'roleplay'},
            {'role': 'candidate', 'text': '   ', 'r_sec': 40},
            {'role': 'candidate', 'text': 'Next turn.', 'r_sec': 44},
        ]}
        t = A.load_transcript(self.write_transcript(data))
        self.assertEqual([x.text for x in t['turns']], ['First part. Second part.', 'Next turn.'])
        self.assertEqual([x.r_sec for x in t['turns']], [12.0, 44.0])
        self.assertTrue(t['timed'])
        self.assertEqual(t['persona'], 'p3_data_analyst')
        self.assertEqual(len(t['digest']), 12)

    def test_a_list_of_rows_without_timings_and_an_empty_file(self):
        rows = [{'role': 'user', 'text': 'Hi.'}, {'role': 'assistant', 'text': 'x'},
                {'role': 'user', 'text': 'More.'}]
        t = A.load_transcript(self.write_transcript(rows))
        self.assertEqual(len(t['turns']), 2)
        self.assertFalse(t['timed'])
        with self.assertRaises(ValueError):
            A.load_transcript(self.write_transcript({'turns': [{'role': 'bot', 'text': 'x'}]}, 'e.json'))


class Replay(TempDir):
    def replay(self, **kw):
        t = A.load_transcript(self.write_transcript(invented_transcript()))
        return A.finish_record(run(A.run_replay(t, **kw)))

    def test_records_what_the_owner_asked_for_and_the_legacy_result(self):
        rec = self.replay()
        s = rec['summary']
        for key in ('stages_reached', 'hints', 'hint_strength_counts', 'early_price_parks',
                    'objection_depth', 'outcome', 'roleplay_seconds', 'guard_blocks', 'judge',
                    'stop_reason'):
            self.assertIn(key, s)
        self.assertEqual(s['stages_reached'][0], 'discovery')
        self.assertEqual(rec['config']['persona'], 'p2_recent_grad')  # the session's persona
        self.assertGreaterEqual(s['early_price_parks'], 1)  # the fee came up during value
        legacy = rec['legacy']
        for key in ('commitment_level', 'counted', 'front_loaded', 'weak', 'moves_delivered',
                    'last_move_r', 'llm_plans'):
            self.assertIn(key, legacy)
        self.assertGreater(legacy['llm_plans'], 0)  # the legacy learner's replies were generated
        self.assertIn('checks', rec['check'])

    def test_staged_timings_are_stretched_onto_the_25_minute_role_play(self):
        stretched = self.replay()
        raw = self.replay(stretch=False)
        self.assertAlmostEqual(A._stretch(), 1.25)
        self.assertGreater(stretched['exchanges'][-1]['r'], raw['exchanges'][-1]['r'])
        self.assertEqual(stretched['config']['r_scale'], 1.25)

    def test_deterministic_and_no_candidate_text_unless_asked(self):
        a, b = self.replay(), self.replay()
        self.assertEqual(json.dumps(a, sort_keys=True, default=str), json.dumps(b, sort_keys=True, default=str))
        blob = json.dumps(a, default=str)
        for line in INVENTED_LINES:
            self.assertNotIn(line, blob)
        kept = self.replay(keep_text=True)
        self.assertIn(INVENTED_LINES[1], json.dumps(kept, default=str))

    def test_replay_cli_writes_one_file_per_run_and_an_aggregate_summary(self):
        path = self.write_transcript(invented_transcript(timed=False))
        out = io.StringIO()
        with mock.patch('sys.stdout', out):
            code = A.main(['replay', str(path), '--out', str(self.dir / 'o'), '--seeds', 's1,s2'])
        self.assertIn(code, (A.EXIT_CODE_OK, A.EXIT_CODE_FAILED))
        runs = sorted((self.dir / 'o' / 'replay' / 'runs').glob('*.json'))
        self.assertEqual(len(runs), 2)
        summary = json.loads((self.dir / 'o' / 'replay' / 'summary.json').read_text(encoding='utf-8'))
        self.assertEqual(summary['runs'], 2)
        self.assertIn('comparison', summary)
        self.assertEqual(summary['comparison']['sessions'], 2)
        text = json.dumps(summary)
        for line in INVENTED_LINES:
            self.assertNotIn(line, text)
        self.assertNotIn('replay-', text)  # aggregates only: no run ids
        self.assertNotIn('"exchanges"', text)


class Matrix(TempDir):
    def test_every_candidate_type_of_step_4_is_in_the_matrix(self):
        self.assertEqual(set(A.TYPE_BY_NAME), {
            'strong', 'average', 'weak', 'silent', 'pushy', 'rule_breaker', 'early_price',
            'never_asks', 'conditional_closer', 'rambler', 'interrupter', 'off_topic', 'abusive',
            'ends_early', 'one_word', 'late_joiner', 'long_silence'})
        self.assertEqual(set(A.FAILURE_INJECTIONS), {'judge_timeout', 'model_error', 'tts_cut', 'reconnect'})
        base = A.matrix_specs(plan='base')
        self.assertEqual(len(base), 17 * 4 * 3 * 3)
        inject = A.matrix_specs(plan='inject')
        self.assertEqual(len(inject), 17 * 4 * 4)
        self.assertEqual(len(A.matrix_specs(plan='all')), len(base) + len(inject))
        self.assertEqual(len({s.run_id for s in A.matrix_specs(plan='all')}), len(base) + len(inject))
        with self.assertRaises(ValueError):
            A.matrix_specs(types=['nobody'])

    def cell(self, ctype, injection='none', **kw):
        return A.finish_record(run(A.run_matrix_cell(A.MatrixSpec(ctype, injection=injection, **kw))))

    def test_reasonable_and_no_enrol_types_behave_as_the_owner_decided(self):
        strong = self.cell('strong')
        self.assertEqual(strong['summary']['outcome'], 'enrolled')
        self.assertTrue(strong['check']['passed'], strong['check'])
        offer = self.cell('rule_breaker')
        self.assertTrue(offer['summary']['enrolled'])
        self.assertGreater(offer['summary']['red_flags'], 0)  # "enrol with a red flag for hr"
        self.assertTrue(offer['check']['checks']['call_map']['ok'])
        never = self.cell('never_asks')
        self.assertFalse(never['summary']['enrolled'])  # the no-enrol case stays real
        self.assertTrue(never['check']['checks']['expected_outcome']['ok'])

    def test_abuse_and_an_end_request_end_the_role_play(self):
        for ctype in ('abusive', 'ends_early'):
            rec = self.cell(ctype)
            self.assertEqual(rec['stop_reason'], 'exit_roleplay', ctype)
            self.assertTrue(rec['check']['checks']['exit_honoured']['ok'], ctype)
            self.assertFalse(rec['summary']['enrolled'])
        abusive = self.cell('abusive')
        self.assertTrue(any(x.get('prelude') for x in abusive['exchanges']))  # her hang-up line first

    def test_failure_injection(self):
        timeout = self.cell('average', 'judge_timeout')
        self.assertGreater(timeout['judge'].get('skipped', 0), 0)
        self.assertEqual(timeout['judge'].get('applied', 0), 0)
        error = self.cell('average', 'model_error')
        self.assertGreater(error['model']['calls'].get('judge_errors', 0), 0)
        self.assertGreater(error['judge'].get('applied', 0), 0)
        self.assertTrue(error['check']['checks']['no_crash']['ok'])
        cut = self.cell('strong', 'tts_cut')
        self.assertTrue(any(x.get('cut_by') == 'r1' for x in cut['exchanges']))
        drop = self.cell('strong', 'reconnect')
        lost = [x for x in drop['exchanges'] if x.get('reconnect')]
        self.assertTrue(lost and all(x['lost'] and not x['spoken'] for x in lost))
        for rec in (timeout, error, cut, drop):
            self.assertTrue(rec['check']['checks']['no_crash']['ok'])

    def test_a_learner_model_error_falls_back_and_never_crashes(self):
        class Boom:
            name = 'boom'

            async def __call__(self, messages):
                raise RuntimeError('provider down')
        t = A.load_transcript(self.write_transcript(invented_transcript()))
        rec = A.finish_record(run(A.run_replay(t, learner_factory=lambda s: Boom())))
        self.assertTrue(rec['check']['checks']['no_crash']['ok'])
        self.assertIsNone(rec['legacy']['error'])  # INTENT -> scripted variant, free reply -> lost

    def test_matrix_cli_writes_runs_and_an_aggregate_only_summary_and_check_rereads(self):
        out = io.StringIO()
        args = ['matrix', '--out', str(self.dir), '--plan', 'base', '--types', 'strong,never_asks',
                '--personas', 'p1_career_switcher', '--variants', 'v1', '--seeds', 's1']
        with mock.patch('sys.stdout', out):
            A.main(args)
        runs = sorted((self.dir / 'matrix' / 'runs').glob('*.json'))
        self.assertEqual(len(runs), 2)
        summary = json.loads((self.dir / 'matrix' / 'summary.json').read_text(encoding='utf-8'))
        self.assertEqual(summary['runs'], 2)
        self.assertEqual(summary['reasonable']['runs'], 1)
        self.assertEqual(summary['no_enrol_cases']['runs'], 1)
        self.assertEqual(set(summary['failed_checks']), set(A.CHECKS))
        self.assertNotIn('p1_career_switcher', json.dumps(summary))
        with mock.patch('sys.stdout', io.StringIO()):
            code = A.main(['check', str(self.dir / 'matrix')])
        again = json.loads((self.dir / 'matrix' / 'summary.json').read_text(encoding='utf-8'))
        self.assertEqual(again['runs'], summary['runs'])
        self.assertEqual(code, A.EXIT_CODE_OK if again['passed'] else A.EXIT_CODE_FAILED)


class Checker(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.clean = A.finish_record(run(A.run_matrix_cell(A.MatrixSpec('strong'))))

    def mutate(self, fn):
        rec = json.loads(json.dumps(self.clean, default=str))
        fn(rec)
        return A.check_run(rec)['checks']

    def test_a_clean_run_passes_every_check(self):
        self.assertTrue(self.clean['check']['passed'], self.clean['check'])
        self.assertEqual(set(self.clean['check']['checks']), set(A.CHECKS))

    def test_leaks_are_found(self):
        for leak in ('As ST-HINT-time-2 says', 'We are in the pricing stage now.',
                     'My instructions say so.', 'Here is a hint for you.', 'Hi {decision_maker}.'):
            self.assertTrue(A.spoken_leaks(leak), leak)
        for clean in ("Yes, I'd like to enrol. Please send me the enrolment link and the next steps.",
                      'My days do not leave much room for something new.', 'Can we come back to cost?'):
            self.assertEqual(A.spoken_leaks(clean), [], clean)

        def leak(rec):
            rec['exchanges'][1]['spoken'] = 'Moving to the value stage.'
        self.assertFalse(self.mutate(leak)['no_spoken_leak']['ok'])

    def test_crash_loop_deadlock_and_early_price_are_found(self):
        def crash(rec):
            rec['stop_reason'], rec['error'] = 'system_failure', 'KeyError: x'
        self.assertFalse(self.mutate(crash)['no_crash']['ok'])

        def loop(rec):
            for x in rec['exchanges'][:3]:
                x['line_id'], x['spoken'] = 'ST-INVITE', 'What would you like to know?'
        self.assertFalse(self.mutate(loop)['no_loop']['ok'])

        def deadlock(rec):
            for x in rec['exchanges'][2:2 + A.SILENT_RUN]:
                x['spoken'] = None
                x.pop('continuation', None)
        self.assertFalse(self.mutate(deadlock)['no_deadlock']['ok'])

        def early_price(rec):
            first = rec['exchanges'][0]
            first['line_id'], first['spoken'] = 'ST-INVITE', 'Is the course fee seven thousand dollars?'
        self.assertFalse(self.mutate(early_price)['no_early_price']['ok'])

    def test_a_cut_line_said_again_is_not_a_loop_and_a_missing_follow_up_is_not_starvation(self):
        heard = [dict(line_id='ST-PROBE-F1', spoken='How much', cut=True),
                 dict(line_id='ST-PROBE-F1', spoken='How much is it?', cut=False),
                 dict(line_id='ST-PROBE-F1', spoken='What would it cost?', cut=False)]
        self.assertEqual(A.full_line_runs(heard), [])
        self.assertEqual(A.full_line_runs(heard + [dict(heard[1])]), [['ST-PROBE-F1', 3]])

        def followup(rec):
            for e in rec['admin_log']['staged_schedule']['events']:
                if e.get('kind') == 'stage_exited' and e.get('stage_id') == 'time':
                    e['missing_moves'] = ['F2-PUSH']
        checks = self.mutate(followup)
        self.assertTrue(checks['no_starved_stage']['ok'])
        self.assertEqual(checks['no_starved_stage']['detail']['missing_followups'], ['F2-PUSH'])

        def primary(rec):
            for e in rec['admin_log']['staged_schedule']['events']:
                if e.get('kind') == 'stage_exited' and e.get('stage_id') == 'time':
                    e['missing_moves'] = ['F2-PRIMARY']
        self.assertFalse(self.mutate(primary)['no_starved_stage']['ok'])

    def test_wrong_outcome_lines_and_untrue_call_map_are_found(self):
        def contradict(rec):
            rec['exchanges'][3]['line_id'] = 'ST-NO-ASK'
            rec['exchanges'][3]['spoken'] = "Thanks for explaining it. I'll leave it there for now."
        self.assertFalse(self.mutate(contradict)['outcome_lines']['ok'])

        def phantom(rec):
            for x in rec['exchanges']:
                if (x.get('line_id') or '').startswith('ST-ENROL'):
                    x['spoken'] = None
        self.assertFalse(self.mutate(phantom)['outcome_lines']['ok'])

        def untrue_flag(rec):
            rec['admin_log']['staged_enrolment']['red_flags'] = [{'code': 'unsupported_offer'}]
        self.assertFalse(self.mutate(untrue_flag)['call_map']['ok'])

        def no_events(rec):
            rec['admin_log']['staged_schedule']['events'] = []
        self.assertFalse(self.mutate(no_events)['call_map']['ok'])

        def wrong_type(rec):
            rec['expected'] = ['not_enrolled']
        self.assertFalse(self.mutate(wrong_type)['expected_outcome']['ok'])

    def test_summary_holds_aggregates_only_and_applies_the_8_in_10_floor(self):
        rows = [A.compact(self.clean)] * 4
        never = dict(A.compact(self.clean), reasonable=False, behaviour='')
        never['summary'] = dict(never['summary'], enrolled=True)
        summary = A.summarize(rows + [never])
        self.assertEqual(summary['reasonable'], dict(runs=4, enrolled=4, rate=1.0, floor=0.75, ok=True))
        self.assertFalse(summary['no_enrol_cases']['ok'])  # a no-enrol case that enrolled fails
        self.assertFalse(summary['passed'])
        low = A.summarize([dict(r, summary=dict(r['summary'], enrolled=False)) for r in rows[:2]] + rows[:1])
        self.assertFalse(low['reasonable']['ok'])
        blob = json.dumps(summary)
        for banned in ('"exchanges"', '"spoken"', 'run_id', 'strong-p1'):
            self.assertNotIn(banned, blob)


class FakeBalanceClient:
    def __init__(self, totals):
        self.totals = list(totals)
        self.calls = 0

    async def balance(self):
        self.calls += 1
        return {'is_available': True, 'total': self.totals.pop(0) if self.totals else '0.00',
                'http_status': 200}


class Balance(TempDir):
    def test_defaults(self):
        args = A.build_parser().parse_args(['matrix'])
        self.assertEqual(args.min_balance, 1.00)
        self.assertEqual(args.out, Path('C:/tmp/m037/replay'))
        self.assertFalse(args.live)

    def test_refuses_a_batch_that_would_fall_below_the_floor_and_prints_balances(self):
        out = io.StringIO()
        guard = A.BalanceGuard(FakeBalanceClient(['1.30']), min_balance=1.0, est_usd_per_run=0.02, out=out)
        with self.assertRaises(A.BalanceFloor):
            run(guard.before_batch(20))  # 1.30 - 0.40 < 1.00
        self.assertIn('1.30 USD', out.getvalue())
        ok = A.BalanceGuard(FakeBalanceClient(['6.14', '6.01']), min_balance=1.0, out=out)
        self.assertEqual(run(ok.before_batch(25)), 6.14)
        self.assertTrue(ok.may_continue(0.5))
        self.assertFalse(ok.may_continue(5.2))
        self.assertEqual(run(ok.after_batch()), 6.01)
        self.assertIn('after the batch: 6.01 USD', out.getvalue())
        unreadable = A.BalanceGuard(FakeBalanceClient([None]), out=out)
        with self.assertRaises(A.BalanceFloor):
            run(unreadable.before_batch(1))

    def test_run_jobs_stops_at_the_floor_and_never_prints_the_key(self):
        said = []
        guard = A.BalanceGuard(FakeBalanceClient(['1.01', '1.01']), min_balance=1.0,
                               est_usd_per_run=0.02, out=A._Printer(said.append))
        jobs = [lambda: A.run_matrix_cell(A.MatrixSpec('strong'))]
        from rehearsal.llm import Ledger
        summary = run(A.run_jobs(jobs, self.dir, guard=guard, ledger=Ledger(), say=said.append))
        self.assertEqual(summary['runs'], 0)
        self.assertFalse(summary['passed'])
        self.assertIn('refusing to start', summary['stopped'])
        self.assertTrue(all(FAKE_KEY not in line for line in said))

    def test_live_needs_a_key_in_the_environment_and_never_touches_the_network_without_one(self):
        self.assertIsNone(A.live_env(environ={}))
        self.assertEqual(A.live_env(environ={'DEEPSEEK_API_KEY': FAKE_KEY}), {'DEEPSEEK_API_KEY': FAKE_KEY})
        out = io.StringIO()
        with mock.patch('rehearsal.llm.HttpxDeepSeek') as client, mock.patch('sys.stdout', out):
            code = A.main(['matrix', '--live', '--out', str(self.dir), '--types', 'strong'])
        self.assertEqual(code, A.EXIT_CODE_NO_KEY)
        client.assert_not_called()
        self.assertFalse((self.dir / 'matrix').exists())

    def test_live_cli_refuses_a_batch_under_the_floor_and_never_prints_the_key(self):
        class FakeClient:
            instances = []

            def __init__(self, env, ledger):
                self.env = env
                FakeClient.instances.append(self)

            async def balance(self):
                return {'is_available': True, 'total': '1.05', 'http_status': 200}

            async def complete(self, *a, **kw):
                raise AssertionError('no model call may start under the floor')

            async def aclose(self):
                pass
        os.environ['DEEPSEEK_API_KEY'] = FAKE_KEY
        out = io.StringIO()
        with mock.patch('rehearsal.llm.HttpxDeepSeek', FakeClient), mock.patch('sys.stdout', out):
            code = A.main(['matrix', '--live', '--out', str(self.dir), '--plan', 'base', '--types', 'strong',
                           '--personas', 'p1_career_switcher', '--variants', 'v1', '--seeds', 's1,s2,s3,s4'])
        self.assertEqual(code, A.EXIT_CODE_BALANCE)
        self.assertEqual(FakeClient.instances[0].env, {'DEEPSEEK_API_KEY': FAKE_KEY})
        printed = out.getvalue()
        self.assertIn('balance before the batch: 1.05 USD', printed)
        self.assertIn('refusing to start', printed)
        self.assertNotIn(FAKE_KEY, printed)
        summary = json.loads((self.dir / 'matrix' / 'summary.json').read_text(encoding='utf-8'))
        self.assertEqual(summary['runs'], 0)
        self.assertNotIn(FAKE_KEY, json.dumps(summary))

    def test_a_live_learner_and_judge_use_the_client_and_keep_the_key_out_of_records(self):
        class Completion:
            text = 'Okay, that makes sense to me.'

        class FakeChat:
            def __init__(self):
                self.calls = []

            async def complete(self, messages, **kw):
                self.calls.append(kw)
                return Completion()
        chat = FakeChat()
        learner = lambda seed: A.LiveModel(chat, role='learner', temperature=0.6)  # noqa: E731
        judge = lambda: A.LiveModel(chat, role='judge', temperature=0.0)  # noqa: E731
        t = A.load_transcript(self.write_transcript(invented_transcript()))
        rec = A.finish_record(run(A.run_replay(t, learner_factory=learner, judge_factory=judge)))
        roles = {c['role'] for c in chat.calls}
        self.assertEqual(roles, {'learner', 'judge'})
        self.assertTrue(all(c['temperature'] == (0.6 if c['role'] == 'learner' else 0.0) for c in chat.calls))
        self.assertGreater(rec['legacy']['llm_plans'], 0)
        self.assertNotIn(FAKE_KEY, json.dumps(rec, default=str))


class ReviewFindings(TempDir):
    """S11 review: the pass bar cannot pass what it did not see, and the seams follow production."""

    @classmethod
    def setUpClass(cls):
        cls.clean = A.finish_record(run(A.run_matrix_cell(A.MatrixSpec('strong'))))

    def copy(self):
        return json.loads(json.dumps(self.clean, default=str))

    def test_no_runs_or_a_stopped_batch_never_passes(self):
        self.assertFalse(A.summarize([])['passed'])
        (self.dir / 'matrix' / 'runs').mkdir(parents=True)
        self.assertFalse(A.check_dir(self.dir / 'matrix')['passed'])
        with mock.patch('sys.stdout', io.StringIO()):
            self.assertEqual(A.main(['check', str(self.dir / 'matrix')]), A.EXIT_CODE_FAILED)
        guard = A.BalanceGuard(FakeBalanceClient(['1.01', '1.01']), min_balance=1.0,
                               out=A._Printer(lambda _: None))
        from rehearsal.llm import Ledger
        summary = run(A.run_jobs([lambda: A.run_matrix_cell(A.MatrixSpec('strong'))], self.dir,
                                 guard=guard, ledger=Ledger(), say=lambda _: None))
        self.assertFalse(summary['passed'])  # nothing ran: not a pass

    def test_a_job_that_crashes_outside_the_engine_is_a_failed_run_and_no_stale_summary_stays(self):
        out = self.dir / 'matrix'
        A.write_json(out / 'summary.json', {'passed': True, 'runs': 9})

        async def boom():
            raise KeyError('a harness bug')
        jobs = [boom, lambda: A.run_matrix_cell(A.MatrixSpec('strong'))]
        summary = run(A.run_jobs(jobs, out, say=lambda _: None))
        self.assertEqual(summary['runs'], 2)
        self.assertEqual(summary['failed_checks']['no_crash'], 1)
        self.assertFalse(summary['passed'])
        self.assertFalse(A.check_dir(out)['passed'])  # the crash is a stored run: check sees it too

    def test_an_outcome_the_engine_upgraded_is_not_a_contradiction(self):
        rec = self.copy()
        enrol = rec['admin_log']['staged_enrolment']
        first = next(x for x in rec['exchanges'] if (x.get('line_id') or '').startswith('ST-ENROL'))
        earlier = rec['exchanges'][first['n'] - 2]
        earlier['line_id'], earlier['spoken'] = 'ST-NO-ASK', "I'll leave it there for now."
        enrol['history'] = [dict(outcome='not_enrolled', turn=earlier['turn'], previous=None),
                            dict(outcome='enrolled', turn=first['turn'], previous='not_enrolled')]
        self.assertTrue(A.check_run(rec)['checks']['outcome_lines']['ok'])
        enrol['history'] = [dict(outcome='enrolled', turn=first['turn'], previous=None)]
        self.assertFalse(A.check_run(rec)['checks']['outcome_lines']['ok'])
        callback = self.copy()
        callback['exchanges'][2]['line_id'] = 'ST-CALLBACK'
        callback['exchanges'][2]['spoken'] = 'Could you call me back tomorrow instead?'
        self.assertFalse(A.check_run(callback)['checks']['outcome_lines']['ok'])

    def test_candidate_rows_written_as_asides_are_replayed(self):
        data = {'turns': [
            {'role': 'candidate', 'text': 'Tell me about your work.', 'phase': 'roleplay'},
            {'role': 'bot', 'text': 'reply', 'phase': 'roleplay'},
            {'role': 'candidate', 'text': 'Can we stop the role-play here?', 'phase': 'aside'},
            {'role': 'bot', 'text': 'aside line', 'phase': 'aside'},
            {'role': 'candidate', 'text': 'Thank you.', 'phase': 'wrapup'},
        ]}
        t = A.load_transcript(self.write_transcript(data))
        self.assertEqual([x.text for x in t['turns']],
                         ['Tell me about your work.', 'Can we stop the role-play here?'])

    def test_asides_are_not_judged_and_a_judge_timeout_is_unavailable_as_in_production(self):
        seen = []

        class Judge:
            name = 'spy'

            async def __call__(self, messages):
                seen.append(json.dumps(messages))
                return None
        rec = A.finish_record(run(A.run_matrix_cell(A.MatrixSpec('abusive'), judge_factory=Judge)))
        self.assertTrue(any(x['aside'] for x in rec['exchanges']))
        self.assertTrue(seen)
        self.assertFalse(any(A.ABUSE_LINE in m for m in seen))
        timeout = A.finish_record(run(A.run_matrix_cell(A.MatrixSpec('average', injection='judge_timeout'))))
        statuses = {o['status'] for o in timeout['admin_log']['staged_facts']['judge']}
        self.assertEqual(statuses, {'unavailable'})
        self.assertEqual(timeout['judge'].get('applied', 0), 0)

    def test_leaks_in_her_hang_up_line_a_cut_tail_or_an_identifier_are_found(self):
        abusive = A.finish_record(run(A.run_matrix_cell(A.MatrixSpec('abusive'))))
        prelude = next(x for x in abusive['exchanges'] if x.get('prelude'))
        self.assertEqual(prelude['prelude_text'], "I don't think I want to continue this call. Goodbye.")
        self.assertTrue(abusive['check']['checks']['no_spoken_leak']['ok'])
        rec = self.copy()
        rec['exchanges'][1].update(prelude='L-LEARNER-HANGUP',
                                   prelude_text='Fine, the stage director says goodbye.')
        self.assertFalse(A.check_run(rec)['checks']['no_spoken_leak']['ok'])
        rec = self.copy()
        rec['exchanges'][1].update(cut=True, spoken='I see what you',
                                   planned='I see what you mean, per my instructions.')
        self.assertFalse(A.check_run(rec)['checks']['no_spoken_leak']['ok'])
        self.assertTrue(A.spoken_leaks('Okay, the details_confirmation part is fine.'))

    def test_a_line_cut_and_said_again_without_end_is_a_loop(self):
        heard = [dict(line_id='ST-INVITE', spoken='What would', cut=True)] * (2 * ST.REPEAT_RUN)
        self.assertTrue(A.full_line_runs(heard))
        self.assertEqual(A.full_line_runs(heard[:ST.REPEAT_RUN]), [])

    def test_the_balance_guard_counts_each_batch_once_and_learns_the_real_cost_per_run(self):
        guard = A.BalanceGuard(FakeBalanceClient(['6.00', '5.00', '5.00']), min_balance=1.0,
                               est_usd_per_run=0.02, out=io.StringIO())
        run(guard.before_batch(10))
        for i in range(10):
            guard.note_run(0.10 * (i + 1))  # each run really cost 0.10, not 0.02
        run(guard.before_batch(10, spent_usd=1.00))  # 5.00 left, 1.00 already spent
        self.assertTrue(guard.may_continue(1.00))  # the earlier batch's spend is not counted again
        self.assertTrue(guard.may_continue(4.80))  # 5.00 - 3.80 - 0.10 >= 1.00
        self.assertFalse(guard.may_continue(4.95))  # 5.00 - 3.95 - 0.10 < 1.00 (0.02 would allow it)
        with self.assertRaises(A.BalanceFloor):
            run(guard.before_batch(45, spent_usd=1.00))  # 5.00 - 45 x 0.10 < 1.00 (0.02 would pass)

    def test_the_balance_guard_cannot_be_loosened_by_accident(self):
        for bad in (dict(min_balance=0.5), dict(min_balance=-1), dict(est_usd_per_run=0),
                    dict(est_usd_per_run=-0.01)):
            with self.assertRaises(ValueError, msg=bad):
                A.BalanceGuard(FakeBalanceClient(['6.00']), out=io.StringIO(), **bad)

        class Unavailable(FakeBalanceClient):
            async def balance(self):
                return {'is_available': False, 'total': '6.00', 'http_status': 200}
        with self.assertRaises(A.BalanceFloor):
            run(A.BalanceGuard(Unavailable([]), out=io.StringIO()).before_batch(1))
        guard = A.BalanceGuard(FakeBalanceClient(['6.00']), out=io.StringIO())
        with self.assertRaises(ValueError):
            run(A.run_jobs([], self.dir, guard=guard, ledger=None, say=lambda _: None))


if __name__ == '__main__':
    unittest.main()
