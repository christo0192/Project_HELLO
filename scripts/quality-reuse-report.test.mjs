#!/usr/bin/env node

/**
 * quality-reuse-report.test.mjs: self-test for the report on whether main's Quality run could have been reused,
 * and that the report can neither fail a run nor touch the workflows that decide something.
 *
 * Run: node scripts/quality-reuse-report.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { report, reportText } from './quality-reuse-report.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflow = (name) => readFileSync(path.join(ROOT, '.github', 'workflows', name), 'utf8').replace(/\r\n/g, '\n');

let checks = 0;
const check = async (name, fn) => {
  await fn();
  checks += 1;
  console.log(`ok - ${name}`);
};

const [MAIN, PREVIOUS, HEAD, TREE, OTHER] = ['a', 'b', 'c', 'd', 'e'].map((letter) => letter.repeat(40));
const run = (extra = {}) => ({ id: 5, head_sha: HEAD, status: 'completed', conclusion: 'success', run_started_at: '2026-01-01T00:00:00Z', ...extra });
/** GitHub's answers for a merge that could have been reused; each test changes one of them. */
const answers = (changes = {}) => ({
  [`git/commits/${MAIN}`]: { tree: { sha: TREE }, parents: [{ sha: PREVIOUS }] },
  [`commits/${MAIN}/pulls`]: [{ number: 7, merge_commit_sha: MAIN, merged_at: '2026-01-01T00:00:00Z', base: { ref: 'main' }, head: { sha: HEAD } }],
  [`git/commits/${HEAD}`]: { tree: { sha: TREE } },
  [`compare/${PREVIOUS}...${HEAD}`]: { behind_by: 0 },
  [`actions/workflows/quality.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`]: { workflow_runs: [run()] },
  'actions/runs/5/jobs?filter=latest&per_page=100': { jobs: [{ name: 'quality', steps: [{ conclusion: 'success' }] }] },
  ...changes,
});
const ask = (changes, sha = MAIN) => {
  const all = answers(changes);
  return report(sha, async (url) => {
    if (!(url in all)) throw new Error(`unexpected ${url}`);
    if (all[url] instanceof Error) throw all[url];
    return all[url];
  });
};
const RUNS = `actions/workflows/quality.yml/runs?head_sha=${HEAD}&event=pull_request&per_page=100`;
const JOBS = 'actions/runs/5/jobs?filter=latest&per_page=100';

await check('yes when the pull request passed Quality with exactly the same files', async () => {
  assert.deepEqual(await ask(), { reusable: true, why: 'pull request 7 passed Quality with exactly these files (run 5)' });
});

await check('steps that the pull request skipped are named', async () => {
  const jobs = [{ name: 'quality-r1-watch', steps: [{ conclusion: 'success' }, { conclusion: 'skipped' }] }, { name: 'web', steps: [{ conclusion: 'success' }] }, { name: 'voice', steps: [{ conclusion: 'skipped' }] }];
  const { reusable, why } = await ask({ [JOBS]: { jobs } });
  assert.equal(reusable, true);
  assert.match(why, /it skipped steps in quality-r1-watch, voice, which main would still have to run$/);
});

await check('no for everything that is different or cannot be proven', async () => {
  const pull = answers()[`commits/${MAIN}/pulls`][0];
  const cases = [
    [{ [`git/commits/${HEAD}`]: { tree: { sha: OTHER } } }, /are not the files of main/],
    [{ [`git/commits/${HEAD}`]: { tree: {} }, [`git/commits/${MAIN}`]: { tree: {}, parents: [{ sha: PREVIOUS }] } }, /are not the files of main/],
    [{ [`compare/${PREVIOUS}...${HEAD}`]: { behind_by: 1 } }, /did not contain main's previous commit bbbbbbbbb/],
    [{ [`compare/${PREVIOUS}...${HEAD}`]: {} }, /did not contain main's previous commit/],
    [{ [`commits/${MAIN}/pulls`]: [] }, /did not come from a pull request/],
    [{ [`commits/${MAIN}/pulls`]: [{ ...pull, merge_commit_sha: OTHER }] }, /did not come from a pull request/],
    [{ [`commits/${MAIN}/pulls`]: [{ ...pull, merged_at: null }] }, /did not come from a pull request/],
    [{ [`commits/${MAIN}/pulls`]: [{ ...pull, base: { ref: 'feat/x' } }] }, /did not come from a pull request/],
    [{ [`commits/${MAIN}/pulls`]: [pull, { ...pull, number: 8 }] }, /more than one pull request/],
    [{ [`commits/${MAIN}/pulls`]: [{ ...pull, head: { sha: 'main' } }] }, /last commit of pull request 7 is not known/],
    [{ [`git/commits/${MAIN}`]: { tree: { sha: TREE }, parents: [{ sha: PREVIOUS }, { sha: OTHER }] } }, /exactly one parent/],
    [{ [RUNS]: { workflow_runs: [] } }, /no finished Quality run/],
    [{ [RUNS]: { workflow_runs: [run({ status: 'in_progress', conclusion: null })] } }, /no finished Quality run/],
    [{ [RUNS]: { workflow_runs: [run({ head_sha: OTHER })] } }, /no finished Quality run/],
    [{ [RUNS]: { workflow_runs: [run({ conclusion: 'failure' })] } }, /ended as failure/],
    [{ [RUNS]: { workflow_runs: [run({ id: 4 }), run({ conclusion: 'cancelled', run_started_at: '2026-01-02T00:00:00Z' })] } }, /ended as cancelled/],
    [{ [JOBS]: { jobs: [] } }, /jobs of the Quality run of pull request 7 could not be read/],
  ];
  for (const [changes, why] of cases) {
    const got = await ask(changes);
    assert.equal(got.reusable, false, String(why));
    assert.match(got.why, why);
  }
  for (const sha of [null, '', 'main', `${MAIN}x`]) assert.equal((await ask({}, sha)).reusable, false);
});

await check('any answer that is missing or broken is a no, never an exception', async () => {
  for (const key of Object.keys(answers())) {
    for (const broken of [new Error('GitHub answered 502'), null, undefined, 'text']) {
      assert.equal((await ask({ [key]: broken })).reusable, false, `${key} ${broken}`);
    }
  }
});

await check('the text says yes or no and why, on one plain line', () => {
  assert.match(reportText({ reusable: true, why: 'x' }), /^### Could have been reused: yes\n\nx\.\n/);
  assert.match(reportText({ reusable: false, why: 'a\n# b <img> `c` [d](e) ::error::x' }), /^### Could have been reused: no\n\na__ b _img_ _c_ _d_\(e\) ::error::x\.\n/);
});

await check('the command ends well even when nothing works', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'reuse-'));
  try {
    const script = path.join(ROOT, 'scripts', 'quality-reuse-report.mjs');
    // Port 9 answers nobody; a folder cannot be written as the summary file.
    const env = { ...process.env, GITHUB_SHA: MAIN, GITHUB_REPOSITORY: 'o/r', GITHUB_API_URL: 'http://127.0.0.1:9', GITHUB_STEP_SUMMARY: '' };
    const silent = spawnSync(process.execPath, [script], { encoding: 'utf8', env });
    assert.equal(silent.status, 0, silent.stderr);
    assert.match(silent.stdout, /Could have been reused: no\n\nit could not be looked up/);
    const unwritable = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { ...env, GITHUB_STEP_SUMMARY: dir } });
    assert.equal(unwritable.status, 0, unwritable.stderr);
    assert.match(unwritable.stdout, /the report could not be written/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await check('the report is a workflow of its own that can only read, and never turns red', () => {
  const text = workflow('quality-reuse-report.yml');
  assert.match(text, /^on:\n {2}push:\n {4}branches: \[main\]\n\npermissions:\n {2}contents: read\n {2}actions: read\n {2}pull-requests: read\n\njobs:$/m);
  assert.doesNotMatch(text.replace(/^\s*#.*$/gm, ''), /write|secrets\.|workflow_run|workflow_call|concurrency/);
  assert.match(text, /^ {4}continue-on-error: true$/m);
  assert.match(text, /timeout-minutes: \d+\n/);
  for (const [, action] of text.matchAll(/uses: (\S+)/g)) assert.match(action, /@[0-9a-f]{40}$/);
});

await check('no other workflow knows of the report', () => {
  const others = readdirSync(path.join(ROOT, '.github', 'workflows')).filter((name) => /\.ya?ml$/.test(name) && name !== 'quality-reuse-report.yml');
  assert.ok(others.length >= 5);
  for (const name of others) {
    const text = workflow(name).replaceAll('scripts/quality-reuse-report.test.mjs', '');
    assert.doesNotMatch(text, /quality-reuse-report|Quality reuse report/, name);
  }
});

console.log(`${checks} checks passed`);
