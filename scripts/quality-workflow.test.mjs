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
const required = ['scope', 'node', 'web', 'voice-worker', 'voice-rigs', 'voice-r1', 'voice-shards', 'voice-collect', 'voice-union', 'r1-watch', 'hiku-brain', 'accent-scorer'];
// The order of the jobs in the file. accent-scorer sits before r1-watch because the watcher's own structure test
// reads everything from `r1-watch:` to the verdict job as the watcher job; a job placed between them would be
// judged by the watcher's install rules.
const fileOrder = ['scope', 'node', 'web', 'voice-worker', 'voice-rigs', 'voice-r1', 'voice-shards', 'voice-collect', 'voice-union', 'accent-scorer', 'r1-watch', 'hiku-brain'];

function assertGraph(text) {
  const graph = jobs(text);
  assert.deepEqual(Object.keys(graph), [...fileOrder, 'quality']);
  assert.match(text, /^name: Quality$/m);
  for (const name of required) {
    if (name === 'voice-union') assert.match(graph[name], /^    if: always\(\)$/m);
    else assert.doesNotMatch(graph[name], /^    if:/m, `${name} must not skip as a job`);
    assert.match(graph[name], /^    runs-on: ubuntu-latest$/m);
    if (name === 'scope') assert.doesNotMatch(graph[name], /^    needs:/m);
    else if (name === 'voice-union') assert.match(graph[name], /^    needs: \[scope, voice-shards, voice-collect\]$/m);
    else assert.match(graph[name], /^    needs: scope$/m);
  }
  const verdict = graph.quality;
  assert.match(verdict, /^    name: quality$/m);
  assert.match(verdict, /^    if: always\(\)$/m);
  assert.match(verdict, /^    needs: \[scope, node, web, voice-worker, voice-rigs, voice-r1, voice-shards, voice-collect, voice-union, r1-watch, hiku-brain, accent-scorer\]$/m);
  const vars = ['SCOPE_RESULT', 'NODE_RESULT', 'WEB_RESULT', 'WORKER_RESULT', 'RIGS_RESULT', 'R1_RESULT', 'SHARDS_RESULT', 'COLLECT_RESULT', 'UNION_RESULT', 'WATCH_RESULT', 'HIKU_BRAIN_RESULT', 'ACCENT_SCORER_RESULT'];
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
    workflow.replace('needs: [scope, node, web, voice-worker, voice-rigs, voice-r1, voice-shards, voice-collect, voice-union, r1-watch, hiku-brain, accent-scorer]', 'needs: [scope, node, voice-worker]'),
    workflow.replace('voice-union, r1-watch, hiku-brain, accent-scorer]', 'voice-union, r1-watch, hiku-brain]'),
    workflow.replace('test "$ACCENT_SCORER_RESULT" = success', 'true'),
    workflow.replace('  accent-scorer:\n', '  accent-scorer:\n    if: false\n'),
    workflow.replace('test "$WATCH_RESULT" = success', 'true'),
    workflow.replace('test "$HIKU_BRAIN_RESULT" = success', 'true'),
    workflow.replace('  hiku-brain:\n', '  hiku-brain:\n    if: false\n'),
    workflow.replaceAll('if: always()', 'if: success()'),
    workflow.replace('test "$NODE_RESULT" = success', 'true'),
    workflow.replace('test "$WEB_RESULT" = success', 'true'),
    workflow.replace('test "$RIGS_RESULT" = success', 'true'),
    workflow.replace('  web:\n', '  web:\n    if: false\n'),
    workflow.replace('needs.node.result', 'needs.scope.result'),
    workflow.replace('  voice-r1:\n', '  voice-r1:\n    if: false\n'),
    workflow.replace('    name: quality\n', '    name: renamed\n'),
  ]) assert.throws(() => assertGraph(bad));
});
check('one decision is forwarded verbatim to all voice consumers', () => {
  assert.equal(workflow.match(/run: node scripts\/ci-voice-test-scope\.mjs/g)?.length, 1);
  assert.match(graph.scope, /fetch-depth: 2/);
  assert.ok(graph.scope.includes('voice_tests: ${{ steps.scope.outputs.voice_tests }}'));
  for (const name of ['voice-worker', 'voice-rigs', 'voice-r1', 'voice-shards', 'voice-collect', 'voice-union']) {
    assert.ok(graph[name].includes('VOICE_TESTS: ${{ needs.scope.outputs.voice_tests }}'));
    assert.ok(graph[name].includes('run: echo "voice_tests=$VOICE_TESTS" >> "$GITHUB_OUTPUT"'));
    assert.equal(graph[name].match(/id: scope/g)?.length, 1);
    assert.ok(graph[name].indexOf('id: scope') < graph[name].indexOf('if: steps.scope.outputs.voice_tests'));
  }
});
check('the compile stays unconditional and every real-SDK suite runs once, on the pinned SDK', () => {
  const compile = graph['voice-worker'].match(/      - name: Compile LiveKit worker\n([\s\S]*?)(?=      - name:)/)?.[1];
  assert.ok(compile);
  assert.doesNotMatch(compile, /        if:/);
  assert.ok(compile.includes('app/voice-livekit/phone_stt.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_tts.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_recovery.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_stale_cancel.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_speech_yield.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_answer_assembly.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_repair_ledger.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_speech_admission.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_early_answers.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_question_slots.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_warm_facts.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_casual_acks.py'));
  assert.ok(compile.includes('app/voice-livekit/phone_m036_bundle.py'));
  for (const tool of ['m036_live_audio', 'm036_live_evidence', 'm036_live_providers', 'm036_live_rig', 'm036_live_scenarios',
                      'm036_caller_validity', 'm036_caller_persona', 'm036_caller_generate', 'm036_caller_responsive',
                      'm036_caller_audit', 'm036_caller_cards', 'm036_caller_rig']) {
    assert.ok(compile.includes(`app/voice-livekit/tools/${tool}.py`));
  }
  for (const test of ['test_noise_suppression', 'test_recorder_flush', 'test_gate_sdk_contract', 'test_endpointing_sdk_contract', 'test_stt_shadow_sdk_contract', 'test_m036_simulator_sdk', 'test_m036_saaras_v4_sdk', 'test_m036_bulbul_v4_sdk', 'test_m036_stale_reply_sdk', 'test_m036_tail_sdk_contract', 'test_m036_speech_yield_sdk', 'test_m036_speech_admission_sdk', 'test_m036_s15_fixed_reinvite_sdk', 'test_m036_s15_unheard_invite_sdk']) {
    assert.ok(graph['voice-worker'].includes(`tests.${test}`));
    assert.ok(!graph['voice-r1'].includes(`tests.${test}`));
  }
  assert.match(graph['voice-worker'], /PHONE_SAARAS_V4_SDK_REQUIRED=1 .*tests\.test_m036_saaras_v4_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*saaras-v4-contract\.log/);
  assert.match(graph['voice-worker'], /M036_SIMULATOR_SDK_REQUIRED=1 .*tests\.test_m036_simulator_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*m036-sim\.log/);
  assert.match(graph['voice-worker'], /PHONE_BULBUL_V4_SDK_REQUIRED=1 .*tests\.test_m036_bulbul_v4_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*bulbul-v4-contract\.log/);
  assert.match(graph['voice-worker'], /PHONE_STALE_REPLY_SDK_REQUIRED=1 .*tests\.test_m036_stale_reply_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*stale-reply-contract\.log/);
  assert.match(graph['voice-worker'], /M036_TAIL_SDK_CONTRACT_REQUIRED=1 .*tests\.test_m036_tail_sdk_contract/);
  assert.match(graph['voice-worker'], /grep -Eq .*m036-tail-contract\.log/);
  assert.match(graph['voice-worker'], /PHONE_SPEECH_YIELD_SDK_REQUIRED=1 .*tests\.test_m036_speech_yield_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*speech-yield-contract\.log/);
  assert.match(graph['voice-worker'], /PHONE_SPEECH_ADMISSION_SDK_REQUIRED=1 .*tests\.test_m036_speech_admission_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*speech-admission-contract\.log/);
  assert.match(graph['voice-rigs'], /M036_LIVE_RIG_SDK_REQUIRED=1 .*tests\.test_m036_live_rig_sdk/);
  assert.match(graph['voice-rigs'], /for module in test_m036_caller_sim_sdk test_m036_caller_rig_sdk test_m036_caller_cli; do/);
  assert.match(graph['voice-rigs'], /M036_CALLER_SDK_REQUIRED=1 .*tests\.\$module/);
  assert.match(graph['voice-rigs'], /grep -Eq .*m036-caller\.log/);
  for (const test of ['test_m036_live_rig_sdk', 'test_m036_g_rig_playout_sdk', 'test_m036_caller_sim_sdk']) {
    assert.equal(workflow.split(test).length - 1, 1, `${test} runs once`);
  }
  assert.match(graph['voice-rigs'], /grep -Eq .*live-rig-sdk\.log/);
  assert.match(graph['voice-worker'], /M036_FIXED_REPLY_SDK_REQUIRED=1 .*tests\.test_m036_s15_fixed_reinvite_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*m036-fixed-reply\.log/);
  assert.match(graph['voice-worker'], /M036_UNHEARD_INVITE_SDK_REQUIRED=1 .*tests\.test_m036_s15_unheard_invite_sdk/);
  assert.match(graph['voice-worker'], /grep -Eq .*m036-unheard-invite\.log/);
  const venv = name => graph[name].match(/python3 -m venv \/tmp\/ns-venv\n(?: +\/tmp\/ns-venv\/bin\/pip install .*\n)+/)?.[0];
  assert.ok(venv('voice-worker'));
  assert.equal(venv('voice-rigs'), venv('voice-worker'), 'the rigs run on the same pins');
  assert.ok(graph['voice-shards'].includes('python3 -m venv /tmp/r1-sdk-venv'));
});
check('both apps run the identical coverage CLI once with unchanged config', () => {
  for (const [app, job] of [['api', 'node'], ['web', 'web']]) {
    const pkg = JSON.parse(read(`app/${app}/package.json`));
    assert.equal(`${pkg.scripts.test} --coverage`, pkg.scripts['test:coverage']);
    assert.equal(pkg.scripts['test:coverage'], 'vitest run --coverage');
    const step = graph[job].match(new RegExp(`working-directory: app/${app}\\n        run: ([^\\n]+)`))?.[1];
    assert.ok(step?.includes('npm test -- --coverage'));
    assert.ok(step?.includes('npm run lint'));
    assert.ok(read(`app/${app}/vitest.config.ts`).includes("reporter: ['text', 'json-summary']"));
    assert.equal(graph[job].match(/npm test -- --coverage/g)?.length, 1);
    assert.equal(graph[job].match(/run: node \.\.\/\.\.\/scripts\/report-ci-coverage\.mjs/g)?.length, 1);
    assert.ok(graph[job].includes(`bash scripts/audit-deps.sh --dir app/${app}`));
  }
  assert.ok(graph.web.includes('run: node scripts/smoke-test-csp.mjs'));
  assert.doesNotMatch(workflow, /run: npm run test:coverage/);
});
check('the API linter refuses files that import each other', () => {
  const { rules } = JSON.parse(read('app/api/.oxlintrc.json'));
  assert.equal(rules['import/no-cycle'], 'error');
  assert.equal(JSON.parse(read('app/api/package.json')).scripts.lint, 'oxlint src');
});
check('caches contain only dependency downloads and are keyed on dependency files', () => {
  for (const [app, job] of [['api', 'node'], ['web', 'web']]) {
    assert.ok(graph[job].includes(`cache: npm\n          cache-dependency-path: app/${app}/package-lock.json`));
  }
  for (const name of ['voice-worker', 'voice-rigs', 'voice-shards', 'voice-collect']) {
    const cache = graph[name].match(/      - name: Cache voice dependency downloads\n([\s\S]*?)(?=      - name:)/)?.[1];
    assert.ok(cache?.includes('path: ~/.cache/pip'));
    assert.ok(cache.includes("hashFiles('app/voice-livekit/requirements*.txt', 'app/voice-livekit/*lock*')"));
    // Not on this workflow: every edit of it would store another copy of the same downloads.
    assert.doesNotMatch(cache, /\.github/);
    assert.doesNotMatch(cache, /restore-keys|path:.*(?:venv|coverage|test)/);
    assert.doesNotMatch(graph[name], /--no-cache-dir/);
  }
});
check('four shards retain interpreter, full collection arguments, verbosity and skip refusal', () => {
  assert.match(graph['voice-shards'], /fail-fast: false\n      matrix:\n        shard: \[1, 2, 3, 4\]/);
  for (const [suite, python] of [['worker', 'python3'], ['r1-sdk', '/tmp/r1-sdk-venv/bin/python']]) {
    const run = graph['voice-shards'].split('\n').find(line => line.includes(`run --suite ${suite} `));
    const collect = graph['voice-collect'].split('\n').find(line => line.includes(`collect --suite ${suite} `));
    assert.ok(run.includes(`${python} ../../scripts/voice-test-shards.py`));
    assert.ok(collect.includes(`${python} ../../scripts/voice-test-shards.py`));
    const args = line => line.split(' -- ')[1].split(' > ')[0];
    assert.equal(args(run), args(collect));
    assert.ok(args(run).endsWith(' -v'));
    assert.ok(run.includes('--shard ${{ matrix.shard }}'));
  }
  assert.ok(graph['voice-shards'].includes("skipped=[0-9]+"));
  assert.ok(graph['voice-shards'].includes('SDK pins drifted'));
  assert.ok(graph['voice-collect'].includes('SDK pins drifted'));
});
check('staged R1 modules are compiled and their tests execute in the matching inventories', () => {
  for (const module of ['r1_stages', 'r1_staged_content']) {
    assert.ok(graph['voice-worker'].includes(`app/voice-livekit/${module}.py`), module);
  }
  for (const job of ['voice-shards', 'voice-collect']) {
    const command = graph[job].split('\n').find(line => line.includes('--suite r1-sdk '));
    for (const module of ['test_r1_staged_contract', 'test_r1_stages', 'test_r1_staged_startup',
      'test_r1_staged_commitment']) {
      assert.ok(command.includes(`tests.${module} `), `${job}: ${module}`);
    }
  }
  for (const module of ['test_r1_staged_contract', 'test_r1_stages', 'test_r1_staged_commitment']) {
    assert.ok(graph['voice-r1'].includes(`tests.${module} `), module);
  }
});
check('all evidence is uploaded on failure and the union is required and fail closed', () => {
  for (const name of ['voice-shards', 'voice-collect']) {
    assert.ok(graph[name].includes("if: always() && steps.scope.outputs.voice_tests != 'skip'"));
    assert.ok(graph[name].includes('if-no-files-found: error'));
    assert.ok(graph[name].includes('overwrite: true'), 'reruns replace their own prior evidence');
    assert.ok(graph[name].includes('path: /tmp/voice-evidence/*.json'));
  }
  assert.ok(graph['voice-shards'].includes('name: voice-shard-${{ matrix.shard }}'));
  assert.ok(graph['voice-collect'].includes('name: voice-inventory'));
  const union = graph['voice-union'];
  assert.ok(union.includes('pattern: voice-*'));
  assert.ok(union.includes('merge-multiple: true'));
  assert.ok(union.includes('python3 scripts/voice-test-shards.py verify --artifacts /tmp/voice-evidence'));
  for (const [variable, job] of [['SCOPE', 'scope'], ['SHARDS', 'voice-shards'], ['COLLECT', 'voice-collect']]) {
    assert.ok(union.includes(`${variable}_RESULT: \${{ needs.${job}.result }}`));
    assert.ok(union.includes(`test "$${variable}_RESULT" = success`));
  }
  assert.ok(graph.node.includes('python3 scripts/voice-test-shards.test.py'));
});
check('the watcher job runs its engine tests and refuses skips', () => {
  const job = graph['r1-watch'];
  assert.match(job, /R1_WATCH_REQUIRE_HEAVY: "1"/);
  assert.ok(job.includes('app/r1-watch/requirements-test.txt'));
  assert.ok(job.includes('app/r1-watch/tools/fetch_models.py'));
  assert.match(job, /grep -Eq '\[0-9\]\+ skipped' \/tmp\/r1-watch-test\.log/);
});
check('the brain job tests without skips, builds the image and smoke-runs it', () => {
  const job = graph['hiku-brain'];
  assert.match(job, /^    name: quality-hiku-brain$/m);
  assert.ok(job.includes('node --test --test-reporter=tap test > /tmp/hiku-brain-test.log'));
  assert.ok(job.includes("grep -Eq '^# skipped 0$' /tmp/hiku-brain-test.log"));
  assert.ok(job.includes('docker build --build-arg HIKU_BRAIN_BUILD=ci --tag hiku-brain:ci app/hiku-brain'));
  assert.ok(job.includes('app/hiku-brain/CLAUDE_CODE_VERSION'));
  assert.ok(job.includes('docker run --rm --network none hiku-brain:ci node src/selfcheck.mjs argv'));
  assert.ok(job.includes('/v1/health') && job.includes('/v1/step'));
  // The brain deploys only by its own manual workflow, never as a side effect of Quality.
  assert.doesNotMatch(job, /flyctl|fly deploy/);
});
check('the accent scorer job installs the hashed pins, lints and tests without skips', () => {
  const job = graph['accent-scorer'];
  assert.match(job, /^    name: quality-accent-scorer$/m);
  assert.match(job, /ACCENT_SCORER_REQUIRE_HEAVY: "1"/);
  assert.ok(job.includes('--require-hashes --no-deps --index-url https://download.pytorch.org/whl/cpu -r app/accent-scorer/requirements-torch.txt'));
  assert.ok(job.includes('--require-hashes -r app/accent-scorer/requirements.txt'));
  assert.ok(job.includes('--require-hashes -r app/accent-scorer/requirements-test.txt'));
  assert.ok(job.includes('/tmp/accent-scorer-venv/bin/ruff check .'));
  assert.match(job, /grep -Eq '\[0-9\]\+ skipped' \/tmp\/accent-scorer-test\.log/);
  // The scorer deploys only by its own manual workflow, never as a side effect of Quality.
  assert.doesNotMatch(job, /flyctl|fly deploy/);
});
check('deploy and branch governance still consume the same public check names', () => {
  assert.ok(read('.github/workflows/deploy-fly.yml').includes('workflows: ["Quality"]'));
  assert.ok(read('.github/branch-governance-policy.json').includes('"quality"'));
});
// GitHub's `&&`, `||`, `==` and format() give the same answers as JavaScript's for these values, so the
// expressions in the files are evaluated here as they stand.
function concurrencyOf(text, github) {
  const blocks = [...text.matchAll(/^( *)concurrency:\n\1  group: (.+)\n\1  cancel-in-progress: (.+)$/gm)];
  assert.equal(blocks.length, 1, 'exactly one concurrency block');
  assert.equal(blocks[0][1], '', 'on the whole workflow, not on a job');
  const format = (template, ...values) => template.replace(/\{(\d)\}/g, (_, index) => String(values[index]));
  const evaluate = source => new Function('github', 'format', `return (${source})`)(github, format);
  return {
    group: blocks[0][2].replace(/\$\{\{(.+?)\}\}/g, (_, source) => evaluate(source)),
    cancel: evaluate(blocks[0][3].match(/^\$\{\{(.+)\}\}$/)[1]),
  };
}
const cancelling = ['quality.yml', 'web-e2e.yml', 'supabase-ci.yml'];
const pullRequest = (number, run_id, workflow = 'Quality') => ({ workflow, run_id, event_name: 'pull_request', event: { pull_request: { number } } });
const other = (event_name, run_id) => ({ workflow: 'Quality', run_id, event_name, ref: 'refs/heads/main', event: {} });
check('a newer push cancels the older run of the same pull request, and of no other', () => {
  for (const file of cancelling) {
    const text = read(`.github/workflows/${file}`);
    const first = concurrencyOf(text, pullRequest(7, 100));
    assert.deepEqual(concurrencyOf(text, pullRequest(7, 101)), first, file);
    assert.equal(first.cancel, true);
    assert.notEqual(concurrencyOf(text, pullRequest(8, 102)).group, first.group);
    assert.notEqual(concurrencyOf(text, pullRequest(7, 103, 'Web E2E')).group, first.group);
  }
});
check('a run on main or a manual run is never cancelled and never waits', () => {
  for (const file of cancelling) {
    const text = read(`.github/workflows/${file}`);
    // Run ids 7 and 8 match pull request numbers on purpose.
    const runs = [other('push', 7), other('push', 8), other('workflow_dispatch', 9), other('workflow_dispatch', 10)];
    const seen = [...runs, pullRequest(7, 11), pullRequest(8, 12)].map(run => concurrencyOf(text, run));
    assert.equal(new Set(seen.map(item => item.group)).size, seen.length, `${file}: every one alone in its group`);
    for (const item of seen.slice(0, runs.length)) assert.equal(item.cancel, false, file);
    // The usual shorter form would put two pushes to main in one group: it must fail here.
    const shared = text.replace(/^  group: .+$/m, '  group: ${{ github.workflow }}-${{ github.ref }}');
    assert.equal(concurrencyOf(shared, runs[0]).group, concurrencyOf(shared, runs[1]).group);
  }
});
check('the three workflows start only on pull requests, main and by hand', () => {
  for (const file of cancelling) {
    const triggers = read(`.github/workflows/${file}`).match(/^on:\n([\s\S]*?)^permissions:/m)[1];
    assert.deepEqual([...triggers.matchAll(/^  ([\w-]+):/gm)].map(match => match[1]), ['pull_request', 'push', 'workflow_dispatch'], file);
    assert.match(triggers, /^  push:\n    branches: \[main\]$/m);
  }
});
console.log(`${checks} checks passed`);
