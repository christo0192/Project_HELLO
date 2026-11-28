#!/usr/bin/env node
// Dependency-free structural pins: this runs before npm ci, like the scope and
// disarm wiring checks. Application test code and thresholds are not duplicated.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = file => readFileSync(path.join(root, file), 'utf8').replace(/\r\n/g, '\n');
const workflow = read('.github/workflows/quality.yml');
let checks = 0;
function check(name, fn) {
  fn();
  checks++;
  console.log(`ok - ${name}`);
}
function jobs(text) {
  return Object.fromEntries([...text.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:|$(?![\s\S]))/gm)]
    .filter(match => text.indexOf(match[0]) > text.indexOf('\njobs:'))
    .map(([, name, body]) => [name, body]));
}
const graph = jobs(workflow);
const required = ['scope', 'node', 'voice-worker', 'voice-r1'];

function assertGraph(text) {
  const graph = jobs(text);
  assert.deepEqual(Object.keys(graph), [...required, 'quality']);
  assert.match(text, /^name: Quality$/m);
  for (const name of required) {
    assert.doesNotMatch(graph[name], /^    if:/m, `${name} must not skip as a job`);
    assert.match(graph[name], /^    runs-on: ubuntu-latest$/m);
    if (name === 'scope') assert.doesNotMatch(graph[name], /^    needs:/m);
    else assert.match(graph[name], /^    needs: scope$/m);
  }
  const verdict = graph.quality;
  assert.match(verdict, /^    name: quality$/m);
  assert.match(verdict, /^    if: always\(\)$/m);
  assert.match(verdict, /^    needs: \[scope, node, voice-worker, voice-r1\]$/m);
  const vars = ['SCOPE_RESULT', 'NODE_RESULT', 'WORKER_RESULT', 'R1_RESULT'];
  for (const [index, name] of required.entries()) {
    assert.ok(verdict.includes(`${vars[index]}: \${{ needs.${name}.result }}`));
  }
  // Exact shell body: fail on failure, cancellation, missing/unknown results or
  // job skips. The only legitimate skips are voice STEPS in successful jobs.
  assert.equal(verdict.match(/        run: \|\n([\s\S]*)/)[1].trim(),
    vars.map(name => `test "$${name}" = success`).join('\n          '));
  assert.doesNotMatch(text, /continue-on-error|\|\|\s*true/);
}
check('parallel jobs feed the unchanged, always-running quality check', () => assertGraph(workflow));
check('a missing dependency, bypassed verdict or conditional job is rejected', () => {
  for (const bad of [
    workflow.replace('needs: [scope, node, voice-worker, voice-r1]', 'needs: [scope, node, voice-worker]'),
    workflow.replace('if: always()', 'if: success()'),
    workflow.replace('test "$NODE_RESULT" = success', 'true'),
    workflow.replace('needs.node.result', 'needs.scope.result'),
    workflow.replace('  voice-r1:\n', '  voice-r1:\n    if: false\n'),
    workflow.replace('    name: quality\n', '    name: renamed\n'),
  ]) assert.throws(() => assertGraph(bad));
});
check('one decision is forwarded verbatim to both voice jobs', () => {
  assert.equal(workflow.match(/run: node scripts\/ci-voice-test-scope\.mjs/g)?.length, 1);
  assert.match(graph.scope, /fetch-depth: 2/);
  assert.ok(graph.scope.includes('voice_tests: ${{ steps.scope.outputs.voice_tests }}'));
  for (const name of ['voice-worker', 'voice-r1']) {
    assert.ok(graph[name].includes('VOICE_TESTS: ${{ needs.scope.outputs.voice_tests }}'));
    assert.ok(graph[name].includes('run: echo "voice_tests=$VOICE_TESTS" >> "$GITHUB_OUTPUT"'));
    assert.equal(graph[name].match(/id: scope/g)?.length, 1);
    assert.ok(graph[name].indexOf('id: scope') < graph[name].indexOf('if: steps.scope.outputs.voice_tests'));
  }
});
check('the compile stays unconditional and the shared SDK venv stays in one job', () => {
  const compile = graph['voice-worker'].match(/      - name: Compile LiveKit worker\n([\s\S]*?)(?=      - name:)/)?.[1];
  assert.ok(compile);
  assert.doesNotMatch(compile, /        if:/);
  for (const test of ['test_noise_suppression', 'test_recorder_flush', 'test_gate_sdk_contract', 'test_endpointing_sdk_contract', 'test_stt_shadow_sdk_contract']) {
    assert.ok(graph['voice-worker'].includes(`tests.${test}`));
    assert.ok(!graph['voice-r1'].includes(`tests.${test}`));
  }
  assert.ok(graph['voice-worker'].includes('python3 -m venv /tmp/ns-venv'));
  assert.ok(graph['voice-r1'].includes('python3 -m venv /tmp/r1-sdk-venv'));
});
check('both apps run the identical coverage CLI once with unchanged config', () => {
  for (const app of ['api', 'web']) {
    const pkg = JSON.parse(read(`app/${app}/package.json`));
    assert.equal(`${pkg.scripts.test} --coverage`, pkg.scripts['test:coverage']);
    assert.equal(pkg.scripts['test:coverage'], 'vitest run --coverage');
    const step = graph.node.match(new RegExp(`working-directory: app/${app}\\n        run: ([^\\n]+)`))?.[1];
    assert.ok(step?.includes('npm test -- --coverage'));
    assert.ok(read(`app/${app}/vitest.config.ts`).includes("reporter: ['text', 'json-summary']"));
  }
  assert.equal(graph.node.match(/npm test -- --coverage/g)?.length, 2);
  assert.equal(graph.node.match(/run: node \.\.\/\.\.\/scripts\/report-ci-coverage\.mjs/g)?.length, 2);
  assert.doesNotMatch(graph.node, /run: npm run test:coverage/);
});
check('caches contain only dependency downloads and are keyed on dependency files', () => {
  assert.ok(graph.node.includes('cache: npm'));
  for (const app of ['api', 'web']) assert.ok(graph.node.includes(`app/${app}/package-lock.json`));
  for (const name of ['voice-worker', 'voice-r1']) {
    const cache = graph[name].match(/      - name: Cache voice dependency downloads\n([\s\S]*?)(?=      - name:)/)?.[1];
    assert.ok(cache?.includes('path: ~/.cache/pip'));
    assert.ok(cache.includes("hashFiles('app/voice-livekit/requirements*.txt', 'app/voice-livekit/*lock*', '.github/workflows/quality.yml')"));
    assert.doesNotMatch(cache, /restore-keys|path:.*(?:venv|coverage|test)/);
    assert.doesNotMatch(graph[name], /--no-cache-dir/);
  }
});
check('deploy and branch governance still consume the same public check names', () => {
  assert.ok(read('.github/workflows/deploy-fly.yml').includes('workflows: ["Quality"]'));
  assert.ok(read('.github/branch-governance-policy.json').includes('"quality"'));
});
console.log(`${checks} checks passed`);
