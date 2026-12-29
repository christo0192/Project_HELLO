#!/usr/bin/env node

/**
 * ci-suite-scope.test.mjs: self-test for the skip of the r1-watch, hiku-brain and accent-scorer suites, plus
 * pins that quality.yml guards their steps and nothing else, and that no suite reads a file the skip would let
 * through.
 *
 * Run: node scripts/ci-suite-scope.test.mjs
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideSuite, firstRelevantPath, SUITES } from './ci-suite-scope.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const NAMES = Object.keys(SUITES);

let checks = 0;
const check = (name, fn) => {
  fn();
  checks += 1;
  console.log(`ok - ${name}`);
};

const onPr = (paths) =>
  Object.fromEntries(NAMES.map((suite) => [suite, decideSuite(suite, { event: 'pull_request', baseRef: 'main', paths }).decision]));
const all = (decision) => ({ r1_watch: decision, hiku_brain: decision, accent_scorer: decision });

check('a pull request in the API, web, phone, database or docs skips all three', () => {
  for (const file of [
    'app/api/src/routes/candidates.ts',
    'app/web/src/pages/DashboardPage.tsx',
    'app/voice-livekit/phone.py',
    'app/supabase/migrations/0258_x.sql',
    'docs/runbooks/ask-hiku.md',
    'README.md',
  ]) assert.deepEqual(onPr([file]), all('skip'), file);
});

check('a change in one of the three folders runs that suite, and only that one', () => {
  for (const suite of NAMES) {
    for (const file of ['Dockerfile', 'README.md', 'tests/new/thing.txt']) {
      assert.deepEqual(onPr(['app/api/src/index.ts', `${SUITES[suite].folder}/${file}`]), { ...all('skip'), [suite]: 'run' });
    }
  }
});

check('the watcher also runs for the API files and the settings list its tests read', () => {
  for (const file of ['wire.ts', 'rules.ts', 'scene.ts', 'a-new-file.ts']) {
    assert.deepEqual(onPr([`app/api/src/lib/r1/meet/integrity/${file}`]), { ...all('skip'), r1_watch: 'run' }, file);
  }
  assert.deepEqual(onPr(['config/environment.schema.json']), { ...all('skip'), r1_watch: 'run' });
  assert.deepEqual(onPr(['app/voice-livekit/r1_identity_presence.py']), { ...all('skip'), r1_watch: 'run' });
});

check('a workflow, a script or a path nobody listed runs all three, and the reason names it', () => {
  for (const file of [
    '.github/workflows/quality.yml',
    '.github/workflows/deploy-r1-watch.yml',
    'scripts/ci-suite-scope.mjs',
    'scripts/ci-voice-test-scope.mjs',
    'scripts/verify-prod-function-drift.sh',
    'config/current-state.json',
    'infra/livekit-r1/fly.toml',
    'app/README.md',
    'app/new-service/main.py',
    'app/voice/run_local.py',
    'app/api',
    'package.json',
    '.gitattributes',
    'docs',
    'x/app/api/src/index.ts',
    '"app/api/src/caf\\303\\251.ts"',
  ]) {
    assert.deepEqual(onPr(['app/api/src/index.ts', file]), all('run'), file);
    for (const suite of NAMES) assert.equal(firstRelevantPath(suite, ['app/api/src/index.ts', file]), file);
  }
});

check('a push to main, a manual run and any other event run all three, whatever the paths', () => {
  for (const event of ['push', 'workflow_dispatch', 'merge_group', 'pull_request_target', '', undefined]) {
    for (const suite of NAMES) {
      assert.equal(decideSuite(suite, { event, baseRef: 'main', paths: ['app/web/src/App.tsx'] }).decision, 'run', String(event));
    }
  }
});

check('a pull request into another branch, an unreadable diff and an empty one run all three', () => {
  for (const suite of NAMES) {
    for (const given of [
      { baseRef: 'feat/x', paths: ['app/web/src/App.tsx'] },
      { baseRef: undefined, paths: ['app/web/src/App.tsx'] },
      { baseRef: 'main', paths: null },
      { baseRef: 'main', paths: undefined },
      { baseRef: 'main', paths: 'app/web/src/App.tsx' },
      { baseRef: 'main', paths: [] },
    ]) assert.equal(decideSuite(suite, { event: 'pull_request', ...given }).decision, 'run', JSON.stringify(given));
  }
});

// ── The lists must stay true: a suite that reads a file outside its folder has to be seen ────

const TEXT = /\.(?:py|mjs|js|sh|ps1|toml|ini|cfg)$|(?:^|\/)Dockerfile$/;
const filesUnder = (dir, prefix = '') =>
  readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    if (/^(?:\.|__pycache__$|node_modules$|venv$)/.test(entry.name)) return [];
    const name = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return filesUnder(`${dir}/${entry.name}`, `${name}/`);
    return TEXT.test(name) ? [{ name, text: readFileSync(path.join(ROOT, dir, entry.name), 'utf8') }] : [];
  });

/**
 * The plain ways to build a path that leaves the service's folder. A static scan, not a proof. Every file is at
 * least one folder deep, so one step up can stay inside; two steps up, or one step up from the service's ROOT, is
 * reported and then has to be known below.
 */
const WAYS_OUT = [
  /\bparents\[(?:[2-9]|\d\d+)\]/,
  /\.parent\.parent\.parent/,
  /\b(?:ROOT|HERE|APP_DIR|REPO)\b(?:\.parent|\s*,\s*["']\.\.)/,
  /\bREPO\s*\//,
  /\.\.[/\\]\.\.(?=["'/\\])/,
  /["']\.\.["']\s*,\s*["']\.\.["']/,
];
const waysOut = (text) =>
  text.split('\n').filter((line) => !/^\s*(?:#|\/\/|\*)/.test(line) && WAYS_OUT.some((pattern) => pattern.test(line))).map((line) => line.trim());

check('the scan catches the plain ways of leaving the folder, and leaves the others alone', () => {
  for (const line of [
    'REPO = Path(__file__).resolve().parents[3]',
    'x = Path(__file__).resolve().parent.parent.parent / "api"',
    'x = ROOT.parent / "api"',
    'x = REPO / "config" / "x.json"',
    "x = readFileSync(new URL('../../api/src/x.ts', import.meta.url))",
    "x = path.join(here, '..', '..', 'api')",
    "x = path.join(APP_DIR, '..', 'api')",
  ]) assert.equal(waysOut(line).length, 1, line);
  for (const line of [
    'ROOT = Path(__file__).resolve().parents[1]',
    'HERE = pathlib.Path(__file__).resolve().parent.parent',
    "import { readConfig } from '../src/env.mjs';",
    '# see REPO / "app" / "api"',
  ]) assert.deepEqual(waysOut(line), [], line);
});

check('the reads outside each folder are the known ones', () => {
  const found = (suite) => filesUnder(SUITES[suite].folder).flatMap(({ name, text }) => waysOut(text).map((line) => `${name}: ${line}`));
  for (const suite of NAMES) assert.ok(filesUnder(SUITES[suite].folder).length >= 10, `${suite}: the scan found too few files`);
  const message = 'a suite reads a new file outside its folder: put it on the `reads` list in ci-suite-scope.mjs, then here';
  assert.deepEqual(found('hiku_brain'), [], message);
  assert.deepEqual(found('accent_scorer'), [], message);
  assert.deepEqual(found('r1_watch').sort(), [
    'tests/test_identity_a1_contracts.py: API_RULES = REPO / "app" / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "rules.ts"',
    'tests/test_identity_a1_contracts.py: API_WIRE = REPO / "app" / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "wire.ts"',
    'tests/test_identity_a1_contracts.py: REPO = Path(__file__).resolve().parents[3]',
    'tests/test_identity_a1_contracts.py: config_src = (REPO / "app" / "r1-watch" / "r1_watch" / "config.py").read_text(encoding="utf-8")',
    'tests/test_identity_a1_contracts.py: schema = (REPO / "config" / "environment.schema.json").read_text(encoding="utf-8")',
    'tests/test_identity_a1_review.py: REPO = Path(__file__).resolve().parents[3]',
    'tests/test_identity_a1_review.py: src = (REPO / "app" / "r1-watch" / "r1_watch" / "app.py").read_text(encoding="utf-8")',
    'tests/test_owner_call_face.py: PRESENCE = Path(__file__).resolve().parents[2] / "voice-livekit" / "r1_identity_presence.py"',
    'tests/test_presence_independent.py: API_WIRE = Path(__file__).resolve().parents[2] / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "wire.ts"',
    'tests/test_scene_notes_independent.py: API_SCENE_TS = ROOT.parent / "api" / "src" / "lib" / "r1" / "meet" / "integrity" / "scene.ts"',
    'tests/test_structure_tools.py: wf = (ROOT.parent.parent / ".github" / "workflows" / "deploy-r1-watch.yml").read_text(encoding="utf-8")',
    'tests/test_structure_tools.py: workflow = (ROOT.parent.parent / ".github" / "workflows" / "quality.yml").read_text(encoding="utf-8")',
  ], message);
  for (const file of ['wire.ts', 'rules.ts', 'scene.ts']) assert.ok(existsSync(path.join(ROOT, 'app/api/src/lib/r1/meet/integrity', file)), file);
  assert.ok(existsSync(path.join(ROOT, 'app/voice-livekit/r1_identity_presence.py')));
});

// ── quality.yml: every step of the three jobs is guarded by its own answer, and no other step is ──

const quality = readFileSync(path.join(ROOT, '.github', 'workflows', 'quality.yml'), 'utf8').replace(/\r\n/g, '\n');
const jobs = Object.fromEntries(
  quality.slice(quality.indexOf('\njobs:')).split(/\n(?= {2}[\w-]+:\n)/).slice(1).map((text) => [text.match(/^ {2}([\w-]+):/)[1], text]),
);
const stepsOf = (job) => jobs[job].split(/^ {6}- /m).slice(1);

check('every step after the checkout carries the guard of its own suite', () => {
  for (const suite of NAMES) {
    const [checkout, ...rest] = stepsOf(SUITES[suite].folder.slice('app/'.length));
    assert.match(checkout, /uses: actions\/checkout@/);
    assert.ok(rest.length >= 5);
    for (const step of rest) assert.ok(step.split('\n')[1] === `        if: needs.scope.outputs.${suite} != 'skip'`, step.split('\n')[0]);
  }
});

check('no step anywhere else is guarded by these answers', () => {
  const guards = quality.match(/^.*needs\.scope\.outputs\.(?:r1_watch|hiku_brain|accent_scorer).*$/gm);
  const expected = NAMES.reduce((sum, suite) => sum + stepsOf(SUITES[suite].folder.slice('app/'.length)).length - 1, 0);
  assert.equal(guards.length, expected);
});

check('the answers come from the script, by way of the scope job', () => {
  assert.match(jobs.scope, /id: suites\n {8}run: node scripts\/ci-suite-scope\.mjs\n/);
  assert.match(jobs.scope, /fetch-depth: 2/);
  for (const suite of NAMES) assert.ok(jobs.scope.includes(`      ${suite}: \${{ steps.suites.outputs.${suite} }}\n`), suite);
  assert.match(jobs.node, /run: node scripts\/ci-suite-scope\.test\.mjs/);
});

console.log(`${checks} checks passed`);
