#!/usr/bin/env python3
"""File-level unittest sharding with independently collected, fail-closed evidence.

Use the original unittest arguments after --. Collection uses unittest's own CLI
parser/loader, including discover's import order and load_tests hooks. Each shard
collects the FULL suite before filtering, preserving import-time stub behaviour.
Only test execution is partitioned. No test result or environment is cached.

Files are dealt by the time they took, from voice-test-times.json (seconds; a file that is not listed counts
as one second). A wrong or old time makes a shard slower, never incomplete: `verify` proves that every test
ran once. To refresh the times, download the voice-* artifacts of a Quality run into one folder and run
`python3 scripts/voice-test-shards.py times --artifacts <folder>`.
"""
import argparse
from collections import Counter
import json
from pathlib import Path
import sys
import time
import unittest

SHARDS = 4
TIMES = Path(__file__).resolve().with_name('voice-test-times.json')


class Collection(unittest.TestProgram):
    def runTests(self):
        pass


def leaves(suite):
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            yield from leaves(item)
        else:
            yield item


def file_key(test):
    # unittest represents import-level skips/errors as synthetic loader tests.
    if test.__class__.__module__ == 'unittest.loader':
        return test._testMethodName
    return test.__class__.__module__


def inventory(suite):
    rows = [{'id': test.id(), 'file': file_key(test)} for test in leaves(suite)]
    require(rows, 'empty collection')
    require(len({row['id'] for row in rows}) == len(rows), 'duplicate collected IDs')
    return rows


def require(condition, message):
    if not condition:
        raise ValueError(message)


def recorded(suite):
    return json.loads(TIMES.read_text(encoding='utf-8')).get(suite, {})


def assigned(rows, shard, times=None):
    require(shard in range(1, SHARDS + 1), 'invalid shard')
    times = times or {}
    # The slowest file first, each to the shard with the least time so far.
    load, dealt = [0] * SHARDS, [set() for _ in range(SHARDS)]
    for file in sorted({row['file'] for row in rows}, key=lambda name: (-times.get(name, 1), name)):
        least = load.index(min(load))
        load[least] += times.get(file, 1)
        dealt[least].add(file)
    files = dealt[shard - 1]
    return [row for row in rows if row['file'] in files]


def select(suite, ids):
    # Keep nested suites and their module/class fixture boundaries intact.
    children = []
    for item in suite:
        if isinstance(item, unittest.TestSuite):
            filtered = select(item, ids)
            if filtered.countTestCases():
                children.append(filtered)
        elif item.id() in ids:
            children.append(item)
    suite._tests = children
    return suite


class RecordedResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.started = []
        self.finished = []
        self.seconds = Counter()

    def startTestRun(self):
        self.clock = time.monotonic()
        super().startTestRun()

    def startTest(self, test):
        self.started.append(test.id())
        super().startTest(test)

    def stopTest(self, test):
        self.finished.append(test.id())
        # Since the last test, so the class and module fixtures before this one count for its file.
        now = time.monotonic()
        self.seconds[file_key(test)] += now - self.clock
        self.clock = now
        super().stopTest(test)


def save(path, data):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + '\n', encoding='utf-8', newline='\n')


def verify(expected, reports):
    rows = expected['tests']
    require(rows and len({row['id'] for row in rows}) == len(rows), 'invalid inventory')
    require(sorted(report['shard'] for report in reports) == [1, 2, 3, 4],
            'missing or duplicate shard')
    seen = []
    for report in reports:
        for key in ('suite', 'args', 'python'):
            require(report[key] == expected[key], f'{key} mismatch')
        require(report['tests'] == rows, 'collection drift')
        selected = assigned(rows, report['shard'], recorded(expected['suite']))
        require(report['selected'] == selected, 'assignment drift')
        ids = [row['id'] for row in selected]
        require(report['successful'] is True, 'failed/error/unexpected-success suite')
        if expected['suite'] == 'r1-sdk':
            require(not report['skipped'], 'SDK skip forbidden')
        # Fixture-level skips have no startTest/stopTest. Map ONLY unittest's
        # explicit setUpClass/setUpModule skip holders to their collected IDs.
        fixture_skips = []
        for skip_id in report['skipped']:
            if skip_id.startswith('setUpClass (') and skip_id.endswith(')'):
                prefix = skip_id[len('setUpClass ('):-1] + '.'
                fixture_skips.extend(i for i in ids if i.startswith(prefix))
            elif skip_id.startswith('setUpModule (') and skip_id.endswith(')'):
                module = skip_id[len('setUpModule ('):-1]
                fixture_skips.extend(row['id'] for row in selected if row['file'] == module)
        for key in ('started', 'finished'):
            require(Counter(report[key] + fixture_skips) == Counter(ids),
                    f'missing/duplicate {key} IDs')
        seen.extend(report['finished'] + fixture_skips)
    require(Counter(seen) == Counter(row['id'] for row in rows), 'union mismatch')


def refresh(root):
    """Whole seconds would tie too many files; below one second is the default anyway."""
    times = {}
    for suite in ('worker', 'r1-sdk'):
        total = Counter()
        for shard in range(1, SHARDS + 1):
            found = list(root.rglob(f'{suite}-{shard}.json'))  # each artifact downloads into a folder of its own
            require(len(found) == 1, f'{suite}-{shard}.json: found {len(found)} times')
            total.update(json.loads(found[0].read_text(encoding='utf-8'))['seconds'])
        times[suite] = {name: round(took, 1) for name, took in sorted(total.items()) if took > 1}
    save(TIMES, times)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['collect', 'run', 'verify', 'times'])
    parser.add_argument('--suite', choices=['worker', 'r1-sdk'])
    parser.add_argument('--output')
    parser.add_argument('--shard', type=int)
    parser.add_argument('--artifacts')
    raw = sys.argv[1:]
    split = raw.index('--') if '--' in raw else len(raw)
    args = parser.parse_args(raw[:split])
    test_args = raw[split + 1:]
    if args.mode == 'times':
        refresh(Path(args.artifacts))
        return 0
    if args.mode == 'verify':
        root = Path(args.artifacts)
        expected_names = {f'{suite}-expected.json' for suite in ('worker', 'r1-sdk')}
        expected_names.update(f'{suite}-{shard}.json' for suite in ('worker', 'r1-sdk')
                              for shard in range(1, SHARDS + 1))
        require({p.name for p in root.iterdir()} == expected_names, 'missing/extra artifacts')
        for suite in ('worker', 'r1-sdk'):
            read = lambda name: json.loads((root / name).read_text(encoding='utf-8'))
            verify(read(f'{suite}-expected.json'),
                   [read(f'{suite}-{n}.json') for n in range(1, SHARDS + 1)])
            print(f'{suite}: all collected IDs accounted for exactly once across 4 shards')
        return 0
    require(args.suite and args.output and test_args, 'suite/output/unittest args required')
    # A script invoked by path otherwise puts scripts/, not the original cwd,
    # on sys.path. Match `python -m unittest` from app/voice-livekit.
    sys.path.insert(0, str(Path.cwd()))
    loader = unittest.TestLoader()
    program = Collection(module=None, argv=['unittest', *test_args],
                         testLoader=loader, exit=False)
    require(not loader.errors, '\n'.join(loader.errors))
    rows = inventory(program.test)
    data = {'suite': args.suite, 'args': test_args, 'python': sys.version, 'tests': rows}
    if args.mode == 'collect':
        save(args.output, data)
        print(f'{args.suite}: collected {len(rows)} IDs')
        return 0
    chosen = assigned(rows, args.shard, recorded(args.suite))
    result = unittest.TextTestRunner(verbosity=program.verbosity,
                                    failfast=program.failfast, buffer=program.buffer,
                                    warnings=program.warnings, tb_locals=program.tb_locals,
                                    resultclass=RecordedResult).run(
        select(program.test, {row['id'] for row in chosen}))
    data.update(shard=args.shard, selected=chosen, started=result.started,
                finished=result.finished, skipped=[test.id() for test, _ in result.skipped],
                successful=result.wasSuccessful(), seconds=result.seconds)
    save(args.output, data)
    return int(not result.wasSuccessful() or (args.suite == 'r1-sdk' and bool(result.skipped)))


if __name__ == '__main__':
    sys.exit(main())
