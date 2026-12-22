// Strict environment reading and the refusal to start (design 3.2, R16, R17, S1 switches).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { FORBIDDEN_ENV, readConfig } from '../src/env.mjs';
import { APP_DIR, TEST_SECRET, TEST_TOKEN } from './helpers.mjs';

const BASE = { HIKU_BRAIN_SECRET: TEST_SECRET };

test('defaults: switched off, Opus 5.6 at medium effort, 0.50 USD per step, concurrency 3 (slice 2), 30 s queue wait, the turn route off', () => {
  const { config, problems } = readConfig(BASE);
  assert.deepEqual(problems, []);
  assert.equal(config.enabled, false, 'HIKU_BRAIN_ENABLED defaults to off');
  assert.equal(config.model, 'claude-opus-5-6');
  assert.equal(config.effort, 'medium');
  assert.equal(config.stepMaxUsd, '0.50');
  assert.equal(config.concurrency, 3);
  assert.deepEqual({ ...config.turn }, { enabled: false, maxMs: 600000, stallMs: 45000, configDir: 'per_run', maxBodyBytes: 8 * 1024 * 1024, machineId: 'local' });
  assert.equal(config.queueWaitMs, 30000);
  assert.equal(config.port, 8080);
  assert.deepEqual(config.paths, {
    home: '/home/hiku', configDir: '/run/hiku/claude', workDir: '/run/hiku/empty', tmpDir: '/run/hiku/tmp',
  });
});

test('the forbidden list is exactly the design 3.2 list', () => {
  assert.deepEqual([...FORBIDDEN_ENV].sort(), [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL', 'CLAUDE_CODE_EFFORT_LEVEL',
    'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_VERTEX',
  ]);
});

for (const name of FORBIDDEN_ENV) {
  test(`refuses to start when ${name} is present (a set value or an empty one)`, () => {
    for (const value of ['some-value', '']) {
      const { problems } = readConfig({ ...BASE, HIKU_BRAIN_ENABLED: 'true', CLAUDE_CODE_OAUTH_TOKEN: TEST_TOKEN, [name]: value });
      assert.equal(problems.length, 1, `${name}=${JSON.stringify(value)}`);
      assert.match(problems[0], new RegExp(`^${name} is set`));
      assert.ok(!problems[0].includes('some-value'), 'a problem never echoes a value');
    }
  });
}

test('HIKU_BRAIN_ENABLED accepts exactly true or false', () => {
  assert.equal(readConfig({ ...BASE, HIKU_BRAIN_ENABLED: 'true', CLAUDE_CODE_OAUTH_TOKEN: TEST_TOKEN }).config.enabled, true);
  assert.equal(readConfig({ ...BASE, HIKU_BRAIN_ENABLED: 'false' }).config.enabled, false);
  for (const bad of ['1', 'yes', 'TRUE', 'on']) {
    const { config, problems } = readConfig({ ...BASE, HIKU_BRAIN_ENABLED: bad, CLAUDE_CODE_OAUTH_TOKEN: TEST_TOKEN });
    assert.equal(config.enabled, false, bad);
    assert.ok(problems.some((p) => p.startsWith('HIKU_BRAIN_ENABLED')), bad);
  }
});

test('the bearer secret is required (32+ characters, no whitespace)', () => {
  assert.ok(readConfig({}).problems.some((p) => p.startsWith('HIKU_BRAIN_SECRET')));
  assert.ok(readConfig({ HIKU_BRAIN_SECRET: 'short' }).problems.some((p) => p.startsWith('HIKU_BRAIN_SECRET')));
  assert.ok(readConfig({ HIKU_BRAIN_SECRET: `${TEST_SECRET} x` }).problems.some((p) => p.startsWith('HIKU_BRAIN_SECRET')));
});

test('the Claude token is required only while the brain is switched on', () => {
  assert.deepEqual(readConfig({ ...BASE, HIKU_BRAIN_ENABLED: 'false' }).problems, []);
  assert.ok(readConfig({ ...BASE, HIKU_BRAIN_ENABLED: 'true' }).problems.some((p) => p.startsWith('CLAUDE_CODE_OAUTH_TOKEN')));
});

test('a fallback model is refused: the brain never passes --fallback-model', () => {
  assert.ok(readConfig({ ...BASE, HIKU_CHAT_FALLBACK_MODEL: 'claude-sonnet-5' }).problems
    .some((p) => p.startsWith('HIKU_CHAT_FALLBACK_MODEL')));
  assert.deepEqual(readConfig({ ...BASE, HIKU_CHAT_FALLBACK_MODEL: '' }).problems, []);
});

test('numbers, effort, model, budget and the token date are checked', () => {
  const cases = [
    ['HIKU_BRAIN_CONCURRENCY', '0'], ['HIKU_BRAIN_CONCURRENCY', '9'], ['HIKU_BRAIN_CONCURRENCY', 'two'],
    ['HIKU_STEP_TIMEOUT_MS', '1000'], ['HIKU_BRAIN_QUEUE_WAIT_MS', '-1'], ['HIKU_BRAIN_PORT', '70000'],
    ['HIKU_CHAT_EFFORT', 'extreme'], ['HIKU_CHAT_MODEL', 'gpt-5'], ['HIKU_CHAT_MODEL', 'claude opus'],
    ['HIKU_STEP_MAX_USD', '1'], ['HIKU_STEP_MAX_USD', '0.00'], ['HIKU_STEP_MAX_USD', '9.99'],
    ['HIKU_CLAUDE_TOKEN_MINTED_ON', '2026-02-30'], ['HIKU_CLAUDE_TOKEN_MINTED_ON', '14/12/2026'],
    ['HIKU_BRAIN_BUILD', 'has space'],
  ];
  for (const [name, value] of cases) {
    const { problems } = readConfig({ ...BASE, [name]: value });
    assert.ok(problems.some((p) => p.startsWith(name)), `${name}=${value}`);
  }
  assert.equal(readConfig({ ...BASE, HIKU_CLAUDE_TOKEN_MINTED_ON: '2026-12-14' }).config.tokenMintedOn, '2026-12-14');
});

test('the server process exits 78 at start-up when a forbidden variable is present, without echoing it', () => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!FORBIDDEN_ENV.includes(k.toUpperCase()) && !k.toUpperCase().startsWith('HIKU_')) env[k] = v;
  }
  const marker = 'forbidden-value-marker-abcdef';
  const run = spawnSync(process.execPath, [path.join(APP_DIR, 'src', 'server.mjs')], {
    env: { ...env, HIKU_BRAIN_SECRET: TEST_SECRET, ANTHROPIC_API_KEY: marker },
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(run.status, 78, `exit status (stderr: ${run.stderr})`);
  const out = `${run.stdout}${run.stderr}`;
  assert.match(out, /refused_to_start/);
  assert.match(out, /ANTHROPIC_API_KEY is set/);
  assert.ok(!out.includes(marker), 'the value is never printed');
  assert.ok(!out.includes(TEST_SECRET), 'the secret is never printed');
});
