// R11 argv snapshot and the design 3.2 child process: allowlisted environment, empty working
// directory, transcript on stdin, a temporary system-prompt file removed after the step.

import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { buildArgv, buildChildEnv, CHILD_ENV_ALLOWLIST } from '../src/runner.mjs';
import { fakeRunner, fixture, scratch, testConfig, TEST_SECRET, TEST_TOKEN } from './helpers.mjs';

const area = scratch();
after(() => area.cleanup());

// R11, written out flag by flag from the ruling (RULINGS.md R11), with <tmp>/system.txt in place.
const R11 = (promptFile) => [
  '-p',
  '--model', 'claude-opus-5-5',
  '--effort', 'medium',
  '--system-prompt-file', promptFile,
  '--tools', '',
  '--disallowedTools', '*',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--permission-mode', 'dontAsk',
  '--permission-prompts', 'none',
  '--max-turns', '1',
  '--max-budget-usd', '0.50',
  '--no-session-persistence',
  '--settings', '{"switchModelsOnFlag":false}',
  '--setting-sources', '',
  '--output-format', 'stream-json',
  '--verbose',
];

test('buildArgv equals the R11 argv exactly, with the default model, effort and step budget', () => {
  const config = testConfig(area.paths);
  assert.deepEqual(buildArgv(config, '/run/hiku/tmp/step-x/system.txt'), R11('/run/hiku/tmp/step-x/system.txt'));
  assert.ok(!buildArgv(config, 'x').includes('--json-schema'), 'R11: no --json-schema');
  assert.ok(!buildArgv(config, 'x').includes('--fallback-model'), 'design 3.3: no fallback model');
  assert.ok(!buildArgv(config, 'x').includes('--bare'), 'design 3.2: not --bare');
});

test('the spawned CLI receives the R11 argv, the allowlisted env, the empty cwd, stdin and the prompt file', async () => {
  const config = testConfig(area.paths);
  const record = area.file('record-1.json');
  const runner = fakeRunner(config, fixture('success.jsonl'), { record });
  const systemPrompt = 'You are Hiku.\nThe catalogue is byte-identical for every user (R20).';
  const transcript = '<hiku_context>today: 2026-12-14</hiku_context>\n<transcript><user seq=1>hello</user></transcript>';
  const result = await runner.step({ systemPrompt, transcript });
  assert.equal(result.ok, true, JSON.stringify(result));

  const seen = JSON.parse(readFileSync(record, 'utf8'));
  const promptFile = seen.argv[seen.argv.indexOf('--system-prompt-file') + 1];
  assert.deepEqual(seen.argv, R11(promptFile), 'argv snapshot');
  assert.equal(path.basename(promptFile), 'system.txt');
  assert.equal(path.dirname(path.dirname(promptFile)), area.paths.tmpDir, 'prompt file lives under the brain tmp dir');
  assert.equal(seen.system_prompt, systemPrompt, 'the prompt file carries the system prompt verbatim');
  assert.equal(existsSync(path.dirname(promptFile)), false, 'the per-step prompt directory is removed after the step');
  assert.equal(seen.stdin, transcript, 'the transcript arrives on stdin');
  assert.equal(path.resolve(seen.cwd), path.resolve(area.paths.workDir), 'cwd is the empty working directory');

  // On Windows (laptop runs only) libuv itself adds the variables a Windows process cannot start
  // without (its fixed "required" list) to every child environment; the brain runs on Linux,
  // where the child environment must be exactly the allowlist.
  const LIBUV_WINDOWS_REQUIRED = ['HOMEDRIVE', 'HOMEPATH', 'LOGONSERVER', 'SYSTEMDRIVE', 'SYSTEMROOT',
    'TEMP', 'USERDOMAIN', 'USERNAME', 'USERPROFILE', 'WINDIR'];
  const keys = Object.keys(seen.env)
    .filter((k) => !k.startsWith('='))
    .map((k) => k.toUpperCase())
    .filter((k) => process.platform !== 'win32' || !LIBUV_WINDOWS_REQUIRED.includes(k))
    .sort();
  assert.deepEqual(keys, [...CHILD_ENV_ALLOWLIST].sort(), 'child environment is exactly the allowlist');
  assert.equal(seen.env.HOME, area.paths.home);
  assert.equal(seen.env.CLAUDE_CONFIG_DIR, area.paths.configDir);
  assert.equal(seen.env.CLAUDE_CODE_OAUTH_TOKEN, TEST_TOKEN);
  for (const name of ['DISABLE_UPDATES', 'DISABLE_AUTOUPDATER', 'CLAUDE_CODE_DISABLE_CLAUDE_MDS',
    'CLAUDE_CODE_DISABLE_AUTO_MEMORY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC']) {
    assert.equal(seen.env[name], '1', name);
  }
  assert.ok(!JSON.stringify(seen.env).includes(TEST_SECRET), 'the bearer secret never reaches the CLI');
  assert.ok(!seen.argv.join(' ').includes(TEST_TOKEN), 'the token is never an argument');
});

test('the child environment inherits nothing but PATH, even when the parent carries outranking variables', () => {
  const config = testConfig(area.paths);
  const parentEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    ANTHROPIC_API_KEY: 'parent-value',
    CLAUDE_CODE_EFFORT_LEVEL: 'high',
    HIKU_BRAIN_SECRET: TEST_SECRET,
    NODE_OPTIONS: '--require something',
    HTTPS_PROXY: 'http://proxy.invalid',
  };
  const env = buildChildEnv(config, parentEnv);
  assert.deepEqual(Object.keys(env).sort(), [...CHILD_ENV_ALLOWLIST].sort());
  assert.equal(env.PATH, parentEnv.PATH);
});

test('without a token the child environment leaves CLAUDE_CODE_OAUTH_TOKEN out instead of sending an empty one', () => {
  const config = testConfig(area.paths, { HIKU_BRAIN_ENABLED: 'false', CLAUDE_CODE_OAUTH_TOKEN: undefined });
  const env = buildChildEnv(config, { PATH: '/bin' });
  assert.equal(Object.hasOwn(env, 'CLAUDE_CODE_OAUTH_TOKEN'), false);
});

test('a configured step budget and effort flow into the argv', () => {
  const config = testConfig(area.paths, { HIKU_STEP_MAX_USD: '0.25', HIKU_CHAT_EFFORT: 'low' });
  const argv = buildArgv(config, 'p');
  assert.equal(argv[argv.indexOf('--max-budget-usd') + 1], '0.25');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'low');
});
