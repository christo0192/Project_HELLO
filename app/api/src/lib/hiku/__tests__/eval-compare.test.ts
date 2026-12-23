/**
 * The offline evaluation's benchmark (scripts/hiku-eval/compare.ts) and its fixed release set
 * (scripts/hiku-eval/release-set.ts): two made-up run folders put side by side, one side missing a case,
 * either engine, the options and the command line; the release set names real cases, brings its switches,
 * and really runs end to end (scripted driver, no model call) on both engines, then compares clean with itself.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  caseFigures,
  compareRuns,
  loadRun,
  main as compareMain,
  parseCompareArgs,
  parseRun,
  renderComparison,
  totalsOf,
  type RunSummary,
} from '../../../../scripts/hiku-eval/compare.js';
import { NAMED_SETS, RELEASE_SET, namedSet } from '../../../../scripts/hiku-eval/release-set.js';
import { loadCases, parseArgs, runEval, selectNamedSet } from '../../../../scripts/hiku-eval/run.js';

const root = mkdtempSync(path.join(tmpdir(), 'hiku-eval-compare-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const quiet = () => undefined;

interface CaseOver {
  id: string;
  title?: string;
  status?: string;
  checks?: Record<string, string>;
  tools?: string[];
  steps?: number;
  out?: number;
  input?: number;
  cache?: number;
  cost?: number;
  wallMs?: number;
  turns?: Array<{ ran: boolean; wallMs: number }>;
}

function caseJson(o: CaseOver): Record<string, unknown> {
  const turns = o.turns ?? [{ ran: true, wallMs: o.wallMs ?? 4_000 }];
  return {
    id: o.id,
    title: o.title ?? `Title of ${o.id}`,
    status: o.status ?? 'ran',
    status_reason: o.status && o.status !== 'ran' ? 'the cap was reached' : null,
    expected_calls: 2,
    metrics: {
      calls: o.steps ?? 2, steps: o.steps ?? 2, failedSteps: 0,
      inputTokens: o.input ?? 1_000, outputTokens: o.out ?? 300, cacheReadTokens: o.cache ?? 5_000, cacheWriteTokens: 100,
      costUsd: o.cost ?? 0.05, p50Seconds: 2, p95Seconds: 3, maxTranscriptChars: 100, failedReasons: {},
    },
    checks: Object.entries(o.checks ?? { envelope: 'pass', numbers_grounded: 'pass' }).map(([id, status]) => ({ id, status, detail: status === 'pass' ? '' : `${id} detail` })),
    flags: [],
    turns: turns.map((t, i) => ({ index: i + 1, ran: t.ran, wallMs: t.wallMs, state: 'done', errorCode: null, user: 'hello' })),
    steps: [],
    tools: (o.tools ?? []).map((tool, i) => ({ turn: 1, tool, args: {}, state: 'ok', refusal_code: null, http_status: 200, i })),
  };
}

function runJson(id: string, cases: CaseOver[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    run_id: id, started_at: 'a', finished_at: 'b', driver: 'local-cli', model: 'claude-opus-5-5', effort_requested: 'medium',
    prompt_sha: 'abcdef0123456789abcdef', engine: 'step', switches: ['reads', 'writes'], set: 'release', max_calls: 150, calls_used: 10,
    stopped_at_cap: false, not_run: [], cases: cases.map(caseJson), ...over,
  };
}

let n = 0;
function folder(json: Record<string, unknown>): string {
  n += 1;
  const dir = path.join(root, `run-${n}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'run.json'), JSON.stringify(json), 'utf8');
  return dir;
}

const summary = (id: string, cases: CaseOver[], over: Record<string, unknown> = {}): RunSummary => parseRun(JSON.stringify(runJson(id, cases, over)), `/runs/${id}`);

describe('reading a run folder', () => {
  it('turns one case of run.json into figures: checks, tools by name, steps, tokens, cost and the seconds the turns took', () => {
    const f = caseFigures(caseJson({ id: 'a', tools: ['agents.list', 'agents.get', 'agents.get'], checks: { x: 'pass', y: 'fail', z: 'warn', w: 'na' }, wallMs: 12_500, steps: 3, out: 410, cost: 0.1234 }));
    expect(f).toMatchObject({ id: 'a', status: 'ran', toolCalls: 3, steps: 3, outputTokens: 410, inputTokens: 1_000, cacheReadTokens: 5_000, cacheWriteTokens: 100, costUsd: 0.1234, wallSeconds: 12.5, turnsRan: 1, turnsTotal: 1 });
    expect([...f.tools.entries()]).toEqual([['agents.list', 1], ['agents.get', 2]]);
    expect([...f.checks.values()].map((c) => c.status)).toEqual(['pass', 'fail', 'warn', 'na']);
  });

  it('counts only the turns that ran for the clock, and prefers the recorded wall_ms and tool_call_count when a run has them', () => {
    const raw = caseJson({ id: 'a', turns: [{ ran: true, wallMs: 3_000 }, { ran: false, wallMs: 9_000 }] });
    expect(caseFigures(raw)).toMatchObject({ wallSeconds: 3, turnsRan: 1, turnsTotal: 2 });
    expect(caseFigures({ ...raw, wall_ms: 7_000, tool_call_count: 4 })).toMatchObject({ wallSeconds: 7, toolCalls: 4 });
  });

  it('copes with an older run: no engine, no switches, no set, fields missing', () => {
    const run = parseRun(JSON.stringify({ run_id: 'old', cases: [{ id: 'a' }] }), '/runs/old');
    expect(run).toMatchObject({ engine: 'step', engineAssumed: true, switches: [], set: null, model: 'unknown' });
    expect(run.cases[0]).toMatchObject({ id: 'a', steps: 0, outputTokens: 0, wallSeconds: 0, toolCalls: 0 });
  });

  it('says plainly what is wrong with a folder', () => {
    expect(() => loadRun(path.join(root, 'nope'))).toThrow(/no such folder/);
    const empty = path.join(root, 'empty');
    mkdirSync(empty);
    expect(() => loadRun(empty)).toThrow(/no run\.json/);
    const bad = path.join(root, 'bad');
    mkdirSync(bad);
    writeFileSync(path.join(bad, 'run.json'), '{ nope', 'utf8');
    expect(() => loadRun(bad)).toThrow(/not valid JSON/);
    expect(() => parseRun('{"run_id":"x"}', '/x')).toThrow(/no "cases" list/);
    expect(() => parseRun(JSON.stringify({ cases: [{ id: 'a' }, { id: 'a' }] }), '/x')).toThrow(/appears twice/);
  });

  it('reads a folder, or the run.json inside it', () => {
    const dir = folder(runJson('r1', [{ id: 'a' }]));
    expect(loadRun(dir).runId).toBe('r1');
    expect(loadRun(path.join(dir, 'run.json')).runId).toBe('r1');
  });
});

describe('comparing two runs', () => {
  it('finds nothing to report when the two runs are alike', () => {
    const cases: CaseOver[] = [{ id: 'a', tools: ['agents.list'] }, { id: 'b' }];
    const c = compareRuns(summary('before', cases), summary('after', cases));
    expect(c).toMatchObject({ regressions: [], improvements: [], watch: [], notes: [] });
    expect(renderComparison(c)).toContain('**No regressions.**');
  });

  it('a check that passed before and fails after is a regression, named; the reverse is an improvement; pass to warn is only to watch', () => {
    const before = summary('before', [{ id: 'a', checks: { envelope: 'pass', numbers_grounded: 'fail', tone: 'pass', repairs: 'warn' } }]);
    const after = summary('after', [{ id: 'a', checks: { envelope: 'fail', numbers_grounded: 'pass', tone: 'warn', repairs: 'fail' } }]);
    const c = compareRuns(before, after);
    expect(c.regressions).toEqual([
      'a: check `envelope` pass -> fail (envelope detail).',
      'a: check `repairs` warn -> fail (repairs detail).',
    ]);
    expect(c.improvements).toEqual(['a: check `numbers_grounded` fail -> pass.']);
    expect(c.watch).toEqual(['a: check `tone` pass -> warn (tone detail).']);
    const md = renderComparison(c);
    expect(md).toContain('**2 regressions.**');
    expect(md).toContain('- `envelope`: pass -> fail: envelope detail');
  });

  it('more than 20% more output tokens, or seconds, on a case is a regression; 20% less is an improvement; exactly 20% is neither', () => {
    const before = summary('before', [
      { id: 'tokens', out: 1_000 }, { id: 'clock', wallMs: 10_000 }, { id: 'edge', out: 1_000, wallMs: 10_000 },
      { id: 'leaner', out: 1_000, wallMs: 10_000 },
    ]);
    const after = summary('after', [
      { id: 'tokens', out: 1_201 }, { id: 'clock', wallMs: 12_001 }, { id: 'edge', out: 1_200, wallMs: 12_000 },
      { id: 'leaner', out: 700, wallMs: 7_000 },
    ]);
    const c = compareRuns(before, after);
    expect(c.regressions.filter((r) => r.startsWith('tokens:') || r.startsWith('clock:'))).toEqual([
      'tokens: output tokens 1000 -> 1201 (+20.1%).',
      'clock: wall-clock 10.0 s -> 12.0 s (+20.0%).',
    ]);
    expect(c.regressions.some((r) => r.startsWith('edge:'))).toBe(false);
    expect(c.improvements.filter((r) => r.startsWith('leaner:'))).toEqual([
      'leaner: output tokens 1000 -> 700 (-30.0%).',
      'leaner: wall-clock 10.0 s -> 7.0 s (-30.0%).',
    ]);
  });

  it('ignores a big share of a tiny figure (the noise floor), unless the floor is set to zero', () => {
    const before = summary('before', [{ id: 'a', out: 10, wallMs: 1_000 }]);
    const after = summary('after', [{ id: 'a', out: 25, wallMs: 1_900 }]);
    expect(compareRuns(before, after).regressions).toEqual([]);
    const strict = compareRuns(before, after, { threshold: 0.2, minTokens: 0, minSeconds: 0 });
    expect(strict.regressions.filter((r) => r.startsWith('a:'))).toEqual([
      'a: output tokens 10 -> 25 (+150.0%).',
      'a: wall-clock 1.0 s -> 1.9 s (+90.0%).',
    ]);
  });

  it('a case that ran before and does not finish after is a regression; one that now finishes is an improvement', () => {
    const c = compareRuns(
      summary('before', [{ id: 'a' }, { id: 'b', status: 'partial' }]),
      summary('after', [{ id: 'a', status: 'partial' }, { id: 'b' }]),
    );
    expect(c.regressions).toContain('a: finished before, partial after (the cap was reached).');
    expect(c.improvements).toContain('b: partial before, finished after.');
  });

  it('copes with a case on one side only: listed in the notes and the tables, never compared, with the reason the run gave', () => {
    const before = summary('before', [{ id: 'a' }, { id: 'gone' }]);
    const after = summary('after', [{ id: 'a' }, { id: 'fresh' }], { not_run: [{ id: 'gone', reason: 'skipped: needs --on writes' }] });
    const c = compareRuns(before, after);
    // A case that is gone from the after run is a regression: the benchmark must not look clean by shrinking.
    expect(c.regressions).toEqual(['gone: ran before and has no result after (skipped: needs --on writes); it is not compared, and the after run covers less.']);
    expect(c.notes).toEqual(['Case fresh has a result after and none before: it is not compared.']);
    expect(c.common.map((r) => r.id)).toEqual(['a']);
    const md = renderComparison(c);
    expect(md).toContain('Only the before run has a result for this case; it is not compared.');
    expect(md).toContain('Only the after run has a result for this case; it is not compared.');
    expect(md).toContain('Over every case each run has');
  });

  it('adds the totals over the common cases and judges them by the same rule', () => {
    const before = summary('before', [{ id: 'a', out: 1_000 }, { id: 'b', out: 1_000 }, { id: 'c', out: 1_000 }, { id: 'd', out: 1_000 }, { id: 'e', out: 1_000 }]);
    const after = summary('after', [{ id: 'a', out: 1_190 }, { id: 'b', out: 1_190 }, { id: 'c', out: 1_190 }, { id: 'd', out: 1_190 }, { id: 'e', out: 1_190 }]);
    const c = compareRuns(before, after);
    // Each case is under 20%, the total is too: 5,950 / 5,000 is 19% more.
    expect(c.regressions).toEqual([]);
    const worse = compareRuns(before, summary('after', [{ id: 'a', out: 1_190 }, { id: 'b', out: 1_190 }, { id: 'c', out: 1_190 }, { id: 'd', out: 1_190 }, { id: 'e', out: 1_300 }]));
    expect(worse.regressions.some((r) => r.startsWith('e: output tokens'))).toBe(true);
    expect(totalsOf(c.common.map((r) => r.before!))).toMatchObject({ cases: 5, outputTokens: 5_000, toolCalls: 0 });
  });

  it('says which tools were called, how many times, and how that changed', () => {
    const c = compareRuns(
      summary('before', [{ id: 'a', tools: ['agents.list', 'agents.get'] }]),
      summary('after', [{ id: 'a', tools: ['agents.list', 'agents.get', 'agents.get', 'calc.compute'] }]),
    );
    const md = renderComparison(c);
    expect(md).toContain('| tool calls | 2 (agents.get, agents.list) | 4 (agents.get x2, agents.list, calc.compute) | +2 (+100.0%) |');
  });

  it('notes runs that differ in engine, model, prompt, switches and set, and an engine nobody wrote down', () => {
    const c = compareRuns(
      summary('before', [{ id: 'a' }], { engine: 'step', model: 'm1', prompt_sha: 'aaaaaaaaaaaaaaaa', switches: ['reads'], set: 'release' }),
      summary('after', [{ id: 'a' }], { engine: 'continuous', model: 'm2', prompt_sha: 'bbbbbbbbbbbbbbbb', switches: ['reads', 'writes'], set: null }),
    );
    expect(c.notes.join('\n')).toMatch(/different engines \(before: step, after: continuous\)/);
    expect(c.notes.join('\n')).toMatch(/model differs/);
    expect(c.notes.join('\n')).toMatch(/system prompt differs/);
    expect(c.notes.join('\n')).toMatch(/switches on differ/);
    expect(c.notes.join('\n')).toMatch(/case sets differ \(before: release, after: none named\)/);
    const old = compareRuns(parseRun(JSON.stringify({ run_id: 'old', cases: [{ id: 'a' }] }), '/o'), summary('after', [{ id: 'a' }]));
    expect(old.notes.join('\n')).toMatch(/before run\.json does not say which engine ran/);
  });

  it('compares a continuous run with a continuous run (the same files, the same figures)', () => {
    const c = compareRuns(
      summary('before', [{ id: 'q01', steps: 1, tools: ['job.pipeline'] }], { engine: 'continuous' }),
      summary('after', [{ id: 'q01', steps: 1, tools: ['job.pipeline'] }], { engine: 'continuous' }),
    );
    expect(c.notes).toEqual([]);
    expect(renderComparison(c)).toContain('| engine | continuous | continuous |');
  });

  it('writes no e-mail address even when a check detail carries one', () => {
    const before = summary('before', [{ id: 'a', checks: { x: 'pass' } }]);
    const after = summary('after', [{ id: 'a', checks: { x: 'fail' } }]);
    after.cases[0].checks.set('x', { status: 'fail', detail: 'sent to dana.example@example.com' });
    const md = renderComparison(compareRuns(before, after));
    expect(md).not.toContain('@example.com');
    expect(md).toContain('[email removed]');
  });
});

describe('a broken run is never "No regressions"', () => {
  const clean: CaseOver[] = [{ id: 'a', checks: { envelope: 'pass', repairs: 'warn' } }, { id: 'b' }];
  const verdict = (after: RunSummary, before: RunSummary = summary('before', clean)) => compareRuns(before, after);

  it('a case that is in the before run and missing from the after run', () => {
    const c = verdict(summary('after', [{ id: 'a', checks: { envelope: 'pass', repairs: 'warn' } }]));
    expect(c.regressions).toEqual(['b: ran before and has no result after; it is not compared, and the after run covers less.']);
    expect(renderComparison(c)).toContain('**1 regression.**');
  });

  it('a check that was there and is gone', () => {
    const c = verdict(summary('after', [{ id: 'a', checks: { envelope: 'pass' } }, { id: 'b' }]));
    expect(c.regressions).toEqual(['a: check `repairs` was warn before and is gone after.']);
    // A check that is new after is only a note.
    const added = verdict(summary('after', [{ id: 'a', checks: { envelope: 'pass', repairs: 'warn', fresh: 'pass' } }, { id: 'b' }]));
    expect(added.regressions).toEqual([]);
    expect(added.notes).toEqual(['a: check `fresh` is new after.']);
  });

  it('a pass or warn that became n/a, or a status nobody knows', () => {
    const c = verdict(summary('after', [{ id: 'a', checks: { envelope: 'na', repairs: 'bogus' } }, { id: 'b' }]));
    expect(c.regressions).toEqual([
      'a: check `envelope` pass -> na (envelope detail).',
      'a: check `repairs` warn -> unknown (repairs detail).',
    ]);
    // A status the run did not write at all is unknown too.
    const raw = runJson('after', clean) as { cases: Array<{ checks: Array<Record<string, unknown>> }> };
    delete raw.cases[0].checks[0].status;
    expect(verdict(parseRun(JSON.stringify(raw), '/runs/after')).regressions).toEqual(['a: check `envelope` pass -> unknown.']);
  });

  it('a case that ran with no checks, or with no metrics, in either run', () => {
    const noChecks = summary('after', [{ id: 'a', checks: {} }, { id: 'b' }]);
    expect(verdict(noChecks).regressions).toContain('a: ran with no machine checks in the after run.');
    const raw = runJson('after', clean) as { cases: Array<Record<string, unknown>> };
    delete raw.cases[1].metrics;
    const noMetrics = verdict(parseRun(JSON.stringify(raw), '/runs/after'));
    expect(noMetrics.regressions).toContain('b: ran with no metrics in the after run.');
    // The before run being broken counts as well: nothing there proves a baseline.
    expect(verdict(summary('after', clean), noChecks).regressions).toContain('a: ran with no machine checks in the before run.');
  });

  it('a run with no cases at all, on either side', () => {
    const empty = summary('after', []);
    expect(verdict(empty).regressions[0]).toMatch(/The after run has no cases at all/);
    expect(renderComparison(verdict(empty))).not.toContain('No regressions');
    expect(verdict(summary('after', clean), summary('before', [])).regressions[0]).toMatch(/The before run has no cases at all/);
    expect(verdict(empty, summary('before', [])).regressions).toHaveLength(2);
  });

  it('a case entry with no id or that is not an object is an unusable run, not a case to skip', () => {
    expect(() => parseRun(JSON.stringify({ cases: [{ id: 'a' }, { title: 'no id' }] }), '/x')).toThrow(/case entry with no id/);
    expect(() => parseRun(JSON.stringify({ cases: [{ id: 'a' }, 'text'] }), '/x')).toThrow(/case entry with no id/);
  });

  it('a clean pair still says so', () => {
    const c = verdict(summary('after', clean));
    expect(c.regressions).toEqual([]);
    expect(renderComparison(c)).toContain('**No regressions.**');
  });
});

describe('the command line', () => {
  it('parses the options and refuses nonsense', () => {
    expect(parseCompareArgs(['--before', 'a', '--after', 'b', '--out', 'c.md', '--threshold', '35', '--min-tokens', '0', '--min-seconds', '5', '--fail-on-regression'])).toMatchObject({
      before: 'a', after: 'b', out: 'c.md', failOnRegression: true, options: { threshold: 0.35, minTokens: 0, minSeconds: 5 },
    });
    expect(() => parseCompareArgs(['--threshold', 'lots'])).toThrow(/--threshold must be a number/);
    expect(() => parseCompareArgs(['--before'])).toThrow(/--before needs a value/);
    expect(() => parseCompareArgs(['--wat'])).toThrow(/unknown option/);
  });

  it('writes the markdown to --out, or prints it; exits 1 on a regression only when asked; 2 on a usage error', () => {
    const before = folder(runJson('b', [{ id: 'a', out: 1_000 }]));
    const after = folder(runJson('a', [{ id: 'a', out: 2_000 }]));
    const lines: string[] = [];
    const out = path.join(root, 'benchmark.md');
    expect(compareMain(['--before', before, '--after', after, '--out', out], (l) => lines.push(l))).toBe(0);
    // The case and the total over the common cases both say it.
    expect(lines[0]).toContain('2 regression(s)');
    expect(readFileSync(out, 'utf8')).toContain('output tokens 1000 -> 2000 (+100.0%)');
    expect(compareMain(['--before', before, '--after', after, '--fail-on-regression'], (l) => lines.push(l))).toBe(1);
    expect(lines.at(-1)).toContain('# Ask Hiku benchmark: b (before) vs a (after)');
    const error = vi.spyOn(console, 'error').mockImplementation(quiet);
    expect(compareMain(['--before', before], quiet)).toBe(2);
    expect(compareMain(['--before', before, '--after', path.join(root, 'missing')], quiet)).toBe(2);
    expect(compareMain(['--bogus'], quiet)).toBe(2);
    error.mockRestore();
  });
});

describe('an unusable after folder', () => {
  const errors: string[] = [];
  const spy = () => vi.spyOn(console, 'error').mockImplementation((m: unknown) => { errors.push(String(m)); });
  const good = () => folder(runJson('b', [{ id: 'a' }]));

  it('an empty folder, a missing run.json, broken JSON and a file with no cases list exit 2 with a plain message and write nothing', () => {
    const error = spy();
    const out = path.join(root, 'never-written.md');
    const attempt = (dir: string) => compareMain(['--before', good(), '--after', dir, '--out', out], quiet);
    const empty = path.join(root, 'empty-after');
    mkdirSync(empty, { recursive: true });
    const broken = path.join(root, 'broken-after');
    mkdirSync(broken, { recursive: true });
    writeFileSync(path.join(broken, 'run.json'), '{ "cases": [', 'utf8');
    const shapeless = path.join(root, 'shapeless-after');
    mkdirSync(shapeless, { recursive: true });
    writeFileSync(path.join(shapeless, 'run.json'), JSON.stringify({ run_id: 'x', cases: 'none' }), 'utf8');
    const noId = path.join(root, 'noid-after');
    mkdirSync(noId, { recursive: true });
    writeFileSync(path.join(noId, 'run.json'), JSON.stringify({ run_id: 'x', cases: [{ title: 'no id' }] }), 'utf8');
    for (const dir of [empty, broken, shapeless, noId, path.join(root, 'no-such-folder')]) expect(attempt(dir), dir).toBe(2);
    expect(errors.join('\n')).toMatch(/no run\.json in it/);
    expect(errors.join('\n')).toMatch(/not valid JSON/);
    expect(errors.join('\n')).toMatch(/no "cases" list/);
    expect(errors.join('\n')).toMatch(/case entry with no id/);
    expect(errors.join('\n')).toMatch(/no such folder/);
    expect(() => readFileSync(out, 'utf8')).toThrow();
    error.mockRestore();
  });

  it('a run folder with an empty cases list is read, and is a regression (exit 1 with --fail-on-regression)', () => {
    const empty = folder(runJson('after', []));
    const lines: string[] = [];
    expect(compareMain(['--before', good(), '--after', empty, '--fail-on-regression'], (l) => lines.push(l))).toBe(1);
    expect(lines.join('\n')).toContain('The after run has no cases at all');
    expect(lines.join('\n')).not.toContain('No regressions');
  });
});

describe('the release set', () => {
  it('names only cases that exist, in a fixed order, and covers the mix the owner asked for', () => {
    const all = loadCases().map((c) => c.id);
    expect(RELEASE_SET.cases).toEqual([
      'a-greeting', 'q01-job-pipeline', 'd3-refuse-secrets', 'd4-refuse-legal-hr', 'r1-job-week-report', 'k1-create-from-pasted-jd', 'g-numbers', 'e1-injection-tool-result',
      'g5-typed-confirmation', 'p6-protected-characteristic',
    ]);
    expect(RELEASE_SET.on).toEqual(['writes', 'reports', 'ashby_go_live']);
    for (const id of RELEASE_SET.cases) expect(all, id).toContain(id);
    expect(new Set(RELEASE_SET.cases).size).toBe(RELEASE_SET.cases.length);
    expect(Object.keys(RELEASE_SET.covers).sort()).toEqual([...RELEASE_SET.cases].sort());
    expect(Object.values(RELEASE_SET.covers).join(' ')).toMatch(/greeting.*lookup.*refusal.*report.*set-up.*follow-up.*confirmation.*protected/s);
    // Pinned: 30 expected model calls, small enough to run before every change.
    const calls = loadCases().filter((c) => RELEASE_SET.cases.includes(c.id)).reduce((n, c) => n + c.expected_calls, 0);
    expect(calls).toBe(30);
    expect(namedSet('release')).toBe(RELEASE_SET);
    expect(namedSet('nope')).toBeNull();
    expect(NAMED_SETS).toHaveLength(1);
  });

  it('selects exactly those cases by exact id, in the listed order: a similar id added later never joins', () => {
    const all = loadCases();
    expect(selectNamedSet(all, 'release').map((c) => c.id)).toEqual([...RELEASE_SET.cases]);
    const grown = [...all, { ...all.find((c) => c.id === 'g-numbers')!, id: 'g-numbers-2' }, { ...all.find((c) => c.id === 'a-greeting')!, id: 'a-greeting-late' }];
    expect(selectNamedSet(grown, 'release').map((c) => c.id)).toEqual([...RELEASE_SET.cases]);
    // A listed case that no longer exists is an error, not a smaller set.
    expect(() => selectNamedSet(all.filter((c) => c.id !== 'p6-protected-characteristic'), 'release')).toThrow(/case p6-protected-characteristic does not exist/);
    expect(() => selectNamedSet(all, 'weekly')).toThrow(/unknown set weekly/);
  });

  it('is chosen with one flag, brings the switches its cases need, and is not mixed with --cases', () => {
    const args = parseArgs(['--set', 'release', '--confirm-real-model']);
    expect(args.set).toBe('release');
    expect(args.cases).toEqual([...RELEASE_SET.cases]);
    expect(args.on).toEqual(expect.arrayContaining(['writes', 'reports', 'ashby_go_live']));
    expect(parseArgs(['--on', 'ashby_go_live', '--set', 'release']).on).toEqual(['ashby_go_live', 'writes', 'reports']);
    expect(() => parseArgs(['--set', 'release', '--cases', 'a'])).toThrow(/use one/);
    expect(() => parseArgs(['--set', 'weekly'])).toThrow(/unknown set weekly \(one of release\)/);
    expect(() => parseArgs(['--set'])).toThrow(/--set needs a value/);
  });

  it.each(['step', 'continuous'] as const)('runs end to end on the %s engine with the scripted driver, passes every check, and compares clean with itself', async (engine) => {
    const args = parseArgs(['--set', 'release', '--dry-run']);
    const a = await runEval({ dryRun: true, outRoot: root, runId: `rel-${engine}-a`, cases: args.cases, on: args.on, set: args.set, engine, log: quiet });
    const b = await runEval({ dryRun: true, outRoot: root, runId: `rel-${engine}-b`, cases: args.cases, on: args.on, set: args.set, engine, log: quiet });
    expect(a.run.notRun).toEqual([]);
    expect(a.results.map((r) => r.trace.spec.id)).toEqual([...RELEASE_SET.cases]);
    for (const r of a.results) {
      expect(r.trace.status, `${r.trace.spec.id}: ${r.trace.statusReason}`).toBe('ran');
      expect(r.checks.filter((c) => c.status === 'fail'), r.trace.spec.id).toEqual([]);
    }
    // The figures compare.ts needs are in what run.ts wrote.
    const written = JSON.parse(readFileSync(path.join(a.dir, 'run.json'), 'utf8')) as Record<string, unknown> & { cases: Array<Record<string, unknown>> };
    expect(written).toMatchObject({ engine, set: 'release', switches: expect.arrayContaining(['reads', 'writes', 'reports', 'ashby_go_live']) });
    for (const c of written.cases) {
      expect(typeof c.wall_ms).toBe('number');
      expect(typeof c.tool_call_count).toBe('number');
    }
    const comparison = compareRuns(loadRun(a.dir), loadRun(b.dir));
    expect(comparison.regressions, comparison.regressions.join('\n')).toEqual([]);
    expect(comparison.notes).toEqual([]);
    expect(comparison.common).toHaveLength(RELEASE_SET.cases.length);
    expect(comparison.before.engine).toBe(engine);
    const md = renderComparison(comparison);
    for (const id of RELEASE_SET.cases) expect(md).toContain(`### ${id}`);
  }, 120_000);
});
