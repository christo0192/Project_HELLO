#!/usr/bin/env node

/**
 * web-e2e-parts.test.mjs: self-test for the dealing of the web E2E spec files.
 *
 * Run: node scripts/web-e2e-parts.test.mjs
 */

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dealFiles, E2E_DIR, partArguments, partName, PARTS, specFiles, TIMES_FILE, timesFrom, UNKNOWN_SECONDS } from './web-e2e-parts.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GLOW = 'r1-meet-glow.e2e.ts';
const times = JSON.parse(readFileSync(TIMES_FILE, 'utf8'));
const files = specFiles();
const PROJECTS = ['desktop', 'mobile'];

let checks = 0;
const check = (name, fn) => {
  fn();
  checks += 1;
  console.log(`ok - ${name}`);
};

check('every spec file is in exactly one part of each project', () => {
  assert.ok(files.length > 30 && files.includes('app.e2e.ts') && files.includes('candidate-r1.e2e.ts'));
  assert.deepEqual(files, globSync('**/*.e2e.ts', { cwd: E2E_DIR }).map((file) => file.replace(/\\/g, '/')).sort());
  for (const project of PROJECTS) {
    assert.deepEqual([...dealFiles(project, files, times).values()].flat().sort(), files, project);
  }
});

check('the parts of a project take about the same time', () => {
  for (const project of PROJECTS) {
    const loads = [...dealFiles(project, files, times)].filter(([part]) => part !== 'glow')
      .map(([, list]) => list.reduce((sum, file) => sum + (times[project][file] ?? 0), 0));
    assert.ok(Math.max(...loads) <= 1.25 * Math.min(...loads), `${project}: ${loads.join(', ')} seconds`);
  }
});

check('the glow tests run alone on desktop, on one worker', () => {
  assert.deepEqual(partArguments('desktop', 'glow', files, times), ['--workers=1', `/${GLOW}`]);
  for (const part of ['1', '2', '3']) {
    const args = partArguments('desktop', part, files, times);
    assert.ok(!args.some((arg) => arg.includes('glow') || arg.startsWith('--')), part);
  }
});

check('the same files are dealt the same way in every job, whatever order the folder gives', () => {
  for (const project of PROJECTS) {
    assert.deepEqual([...dealFiles(project, [...files].reverse(), times)], [...dealFiles(project, files, times)]);
  }
});

check('a new file gets a part, and counts as a middling one until it is measured', () => {
  const grown = [...files, 'zz-new.e2e.ts'];
  for (const project of PROJECTS) {
    assert.equal([...dealFiles(project, grown, times).values()].flat().filter((file) => file === 'zz-new.e2e.ts').length, 1);
  }
  const few = { desktop: { 'a.e2e.ts': UNKNOWN_SECONDS + 1, 'b.e2e.ts': UNKNOWN_SECONDS - 1, 'c.e2e.ts': 1 } };
  const dealt = dealFiles('desktop', ['a.e2e.ts', 'b.e2e.ts', 'c.e2e.ts', 'new.e2e.ts'], few);
  assert.deepEqual([dealt.get('1'), dealt.get('2'), dealt.get('3')], [['a.e2e.ts'], ['new.e2e.ts'], ['b.e2e.ts', 'c.e2e.ts']]);
});

check('without any times every file is still dealt once', () => {
  for (const given of [{}, { desktop: {} }]) assert.deepEqual([...dealFiles('desktop', files, given).values()].flat().sort(), files);
});

check('an unknown part, an empty one and a name the shell could read are errors, not an unfiltered run', () => {
  assert.throws(() => partArguments('desktop', '4', files, times), /no part/);
  assert.throws(() => partArguments('mobile', 'glow', files, times), /no part/);
  assert.throws(() => partArguments('tablet', '1', files, times), /no part/);
  assert.throws(() => partArguments(undefined, undefined, files, times), /no part/);
  assert.throws(() => partArguments('desktop', '3', [GLOW, 'a.e2e.ts'], times), /no spec file/);
  assert.throws(() => partArguments('desktop', 'glow', ['a.e2e.ts'], times), /no spec file/);
  for (const name of ['a b.e2e.ts', '$(x).e2e.ts', '*.e2e.ts', 'a;b.e2e.ts']) {
    assert.throws(() => partArguments('mobile', '1', [name], times), /may only use/, name);
  }
});

check('no filter takes a file of another part', () => {
  // Playwright reads a filter as a case-insensitive pattern over the whole path.
  for (const file of files) {
    const filter = new RegExp(`/${file}`, 'gi');
    assert.deepEqual(files.filter((other) => `/repo/app/web/e2e/${other}`.match(filter)), [file]);
  }
});

check('the parts have different names, and every project of the suite has some', () => {
  assert.equal(new Set(PARTS.map(partName)).size, PARTS.length);
  assert.deepEqual([...new Set(PARTS.map(({ project }) => project))], PROJECTS);
  assert.throws(() => dealFiles('tablet', files, times), /no parts/);
});

check('new times are the mean of the reports, per project and file, nested suites included', () => {
  const report = (ms) => ({
    suites: [{ file: 'a.e2e.ts', specs: [{ file: 'a.e2e.ts', tests: [{ projectName: 'desktop', results: [{ duration: ms }] }] }],
      suites: [{ specs: [{ file: 'a.e2e.ts', tests: [{ projectName: 'desktop', results: [{ duration: 1000 }] }, { projectName: 'mobile', results: [] }] }] }] }],
  });
  assert.deepEqual(timesFrom([report(9000), report(19000)]), { desktop: { 'a.e2e.ts': 15 }, mobile: { 'a.e2e.ts': 0 } });
});

check('the command prints and hands over the arguments, and fails for a part that does not exist', () => {
  const run = (...args) => spawnSync(process.execPath, [path.join(HERE, 'web-e2e-parts.mjs'), ...args], { encoding: 'utf8', env: { ...process.env, GITHUB_OUTPUT: '' } });
  assert.equal(run('desktop', 'glow').stdout, `desktop glow: --workers=1 /${GLOW}\n`);
  for (const args of [['desktop'], ['desktop', '9'], [], ['times']]) assert.notEqual(run(...args).status, 0, args.join(' '));
});

console.log(`${checks} checks passed`);
