"""Offline adversarial controls for the CI test inventory and union contract."""
import copy
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name('voice-test-shards.py')
spec = importlib.util.spec_from_file_location('shards', SCRIPT)
shards = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shards)


class UnionTests(unittest.TestCase):
    def setUp(self):
        self.expected = {'suite': 'worker', 'args': ['discover', '-v'], 'python': sys.version,
                         'tests': [{'id': f'test_{n}.Case.test_ok', 'file': f'test_{n}'}
                                   for n in range(8)]}
        self.reports = []
        for n in range(1, 5):
            selected = shards.assigned(self.expected['tests'], n)
            self.reports.append(dict(self.expected, shard=n, selected=selected,
                                     successful=True, skipped=[],
                                     started=[r['id'] for r in selected],
                                     finished=[r['id'] for r in selected]))

    def test_valid_union(self):
        shards.verify(self.expected, self.reports)

    def test_assignment_is_stable_and_keeps_every_file_together(self):
        rows = self.expected['tests'] + [
            {'id': 'test_0.Other.test_ok', 'file': 'test_0'},
            {'id': 'test_7.Other.test_ok', 'file': 'test_7'},
        ]
        owners = {}
        for shard in range(1, 5):
            selected = shards.assigned(rows, shard)
            self.assertEqual({r['id'] for r in selected},
                             {r['id'] for r in shards.assigned(list(reversed(rows)), shard)})
            for row in selected:
                self.assertEqual(owners.setdefault(row['file'], shard), shard)
        self.assertEqual(set(owners), {row['file'] for row in rows})
        self.assertEqual([owners[f'test_{n}'] for n in range(8)], [1, 2, 3, 4] * 2)
        for invalid in (0, 5):
            with self.assertRaises(ValueError):
                shards.assigned(rows, invalid)

    def test_files_are_dealt_by_their_time(self):
        rows = self.expected['tests']
        times = {'test_3': 90, 'test_5': 40, 'test_1': 40, 'test_0': 35, 'unknown': 500}
        dealt = [{r['file'] for r in shards.assigned(rows, n, times)} for n in range(1, 5)]
        self.assertEqual(dealt[0], {'test_3'}, 'the slowest file runs alone')
        self.assertEqual(sorted(name for part in dealt for name in part), sorted(r['file'] for r in rows))
        load = [sum(times.get(name, 1) for name in part) for part in dealt]
        self.assertLess(max(load[1:]) - min(load[1:]), 5)

    def test_the_recorded_times_are_used_by_both_sides(self):
        slow = max(shards.recorded('worker').items(), key=lambda row: row[1])[0]
        rows = [{'id': f'{name}.Case.test_ok', 'file': name} for name in ('test_a', 'test_b', 'test_c', slow)]
        self.assertEqual([r['file'] for r in shards.assigned(rows, 1, shards.recorded('worker'))], [slow])
        self.expected['tests'] = rows
        self.reports = []
        for n in range(1, 5):
            selected = shards.assigned(rows, n, shards.recorded('worker'))
            ids = [r['id'] for r in selected]
            self.reports.append(dict(self.expected, shard=n, selected=selected, successful=True, skipped=[],
                                     started=ids, finished=list(ids)))
        shards.verify(self.expected, self.reports)

    def test_missing_duplicate_failed_drift_and_incomplete_are_rejected(self):
        mutations = [
            lambda r: r.pop(),
            lambda r: r.append(r[0]),
            lambda r: r[0].update(shard=2),
            lambda r: r[0].update(successful=False),
            lambda r: r[0].update(suite='r1-sdk'),
            lambda r: r[0].update(args=['different']),
            lambda r: r[0].update(python='different'),
            lambda r: r[0].update(tests=[]),
            lambda r: r[0].update(selected=[]),
            lambda r: r[0]['started'].pop(),
            lambda r: r[0]['finished'].pop(),
            lambda r: r[0]['finished'].append(r[0]['finished'][0]),
            lambda r: r[0]['started'].append('unexpected.id'),
        ]
        for mutate in mutations:
            with self.subTest(mutation=mutate):
                reports = copy.deepcopy(self.reports)
                mutate(reports)
                with self.assertRaises(ValueError):
                    shards.verify(self.expected, reports)

    def test_worker_skips_remain_allowed_but_sdk_skips_fail(self):
        self.reports[0]['skipped'] = [self.reports[0]['finished'][0]]
        shards.verify(self.expected, self.reports)
        self.expected['suite'] = 'r1-sdk'
        for report in self.reports:
            report['suite'] = 'r1-sdk'
        with self.assertRaisesRegex(ValueError, 'SDK skip'):
            shards.verify(self.expected, self.reports)

    def test_explicit_fixture_skip_accounts_for_unstarted_worker_tests_only(self):
        report = self.reports[0]
        test_id = report['finished'].pop()
        report['started'].remove(test_id)
        report['skipped'] = [f'setUpClass ({test_id.rsplit(".", 1)[0]})']
        shards.verify(self.expected, self.reports)
        report['skipped'] = ['setUpClass (wrong.Class)']
        with self.assertRaises(ValueError):
            shards.verify(self.expected, self.reports)

    def test_module_fixture_skip_preserves_the_original_worker_skip_policy(self):
        report = self.reports[0]
        skipped = report['selected'][0]
        report['started'].remove(skipped['id'])
        report['finished'].remove(skipped['id'])
        report['skipped'] = [f"setUpModule ({skipped['file']})"]
        shards.verify(self.expected, self.reports)
        report['finished'].append(skipped['id'])
        with self.assertRaises(ValueError):
            shards.verify(self.expected, self.reports)

    def test_empty_or_duplicate_inventory_fails(self):
        for rows in ([], self.expected['tests'] * 2):
            with self.assertRaises(ValueError):
                shards.verify(dict(self.expected, tests=rows), self.reports)


class ExecutionTests(unittest.TestCase):
    def test_real_cli_collection_four_runs_and_union_with_fixture_and_skip(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            tests = root / 'tests'
            tests.mkdir()
            (tests / '__init__.py').write_text('')
            for n in range(8):
                (tests / f'test_{n}.py').write_text('''import unittest
class Case(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.ready = True
    def test_ok(self):
        self.assertTrue(self.ready)
    def test_subtests(self):
        for n in range(2):
            with self.subTest(n=n): self.assertGreaterEqual(n, 0)
''')
            def run(mode, suite, output, extra=()):
                command = [sys.executable, str(SCRIPT), mode, '--suite', suite,
                           '--output', str(output), *extra, '--', 'discover',
                           '-s', 'tests', '-p', 'test_*.py', '-v']
                result = subprocess.run(command, cwd=root, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                return json.loads(output.read_text())
            evidence = root / 'evidence'
            for suite in ('worker', 'r1-sdk'):
                expected = run('collect', suite, evidence / f'{suite}-expected.json')
                self.assertEqual(len(expected['tests']), 16)
                reports = [run('run', suite, evidence / f'{suite}-{n}.json',
                               ['--shard', str(n)]) for n in range(1, 5)]
                shards.verify(expected, reports)
                timed = [name for report in reports for name in report['seconds']]
                self.assertEqual(sorted(timed), sorted({row['file'] for row in expected['tests']}))
            command = [sys.executable, str(SCRIPT), 'verify', '--artifacts', str(evidence)]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            (evidence / 'extra.json').write_text('{}')
            self.assertNotEqual(subprocess.run(command, capture_output=True).returncode, 0)

            # The real CLI must fail on skips in the SDK suite and failures in
            # either suite, while emitting evidence that the union rejects.
            fixture = tests / 'test_0.py'
            for source, successful, sdk_only in [
                ('import unittest\n@unittest.skip("worker only")\n'
                 'class Case(unittest.TestCase):\n    def test_skip(self): pass\n', True, True),
                ('import unittest\nclass Case(unittest.TestCase):\n'
                 '    def test_bad(self): self.fail("deliberate")\n', False, False),
                ('import unittest\nclass Case(unittest.TestCase):\n'
                 '    @classmethod\n    def setUpClass(cls): raise RuntimeError("fixture")\n'
                 '    def test_bad(self): pass\n', False, False),
            ]:
                fixture.write_text(source)
                for suite in ('worker', 'r1-sdk'):
                    with self.subTest(source=source, suite=suite):
                        output = root / f'{suite}-failed.json'
                        result = subprocess.run(
                            [sys.executable, str(SCRIPT), 'run', '--suite', suite,
                             '--shard', '1', '--output', str(output), '--',
                             'discover', '-s', 'tests', '-p', 'test_*.py', '-v'],
                            cwd=root, capture_output=True, text=True)
                        self.assertEqual(result.returncode, int(not (sdk_only and suite == 'worker')),
                                         result.stderr)
                        self.assertEqual(json.loads(output.read_text())['successful'], successful)

            # A failed import cannot silently shrink the expected inventory.
            fixture.write_text('raise RuntimeError("collection failure")\n')
            result = subprocess.run(
                [sys.executable, str(SCRIPT), 'collect', '--suite', 'worker',
                 '--output', str(root / 'invalid.json'), '--', 'discover', '-s', 'tests'],
                cwd=root, capture_output=True, text=True)
            self.assertNotEqual(result.returncode, 0)
            self.assertFalse((root / 'invalid.json').exists())

    def test_failures_subtests_expected_failures_and_skips_keep_unittest_semantics(self):
        class Sample(unittest.TestCase):
            def test_failure(self):
                self.fail('deliberate')
            def test_subtest(self):
                with self.subTest(case=1):
                    self.fail('deliberate subtest')
            @unittest.expectedFailure
            def test_expected(self):
                self.fail('expected')
            @unittest.skip('allowed only in worker')
            def test_skip(self):
                pass
        suite = unittest.defaultTestLoader.loadTestsFromTestCase(Sample)
        result = unittest.TextTestRunner(stream=io.StringIO(),
                                        resultclass=shards.RecordedResult).run(suite)
        self.assertFalse(result.wasSuccessful())
        self.assertEqual(len(result.started), 4)
        self.assertEqual(result.started, result.finished)
        self.assertEqual(len(result.failures), 2)
        self.assertEqual(len(result.skipped), 1)
        self.assertEqual(len(result.expectedFailures), 1)


if __name__ == '__main__':
    unittest.main(verbosity=2)
